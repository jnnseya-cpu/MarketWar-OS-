import { NextRequest, NextResponse } from "next/server";
import {
  createProject, getProject, listProjects, patchProject, deleteProject,
  putScenes, listScenes, patchScene, putTimeline, getTimeline,
  PRODUCTION_MODES, BUILDABLE_MODES, modeBuildable, modePhase, projectFrame,
  type ProductionMode,
} from "@/backend/video-projects";
import {
  priceCatalogue, estimateProduction, authorise, budgetReport, fitsAuthorisation,
} from "@/backend/video-budget";
import { produce, routingInputFor, costInputFor, timelineFromScenes, EXECUTABLE_METHODS, executableMethods, premiumAvailability } from "@/backend/video-director";
import { routeProduction } from "@/shared/animation-router";
import { renderCapability, detectCuts, probeFile } from "@/backend/video-render-local";
import { planShots, shotSummary } from "@/shared/video-repurpose";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Fetch a source video just long enough to measure its shots.
 *
 * The production's own fetch lives in the director; this one exists because
 * finding the cuts happens BEFORE there is a storyboard to produce, and a door
 * that measured nothing until the first render would make the customer guess.
 * The file is deleted in the `finally` of the action that calls it.
 */
async function fetchSourceForCuts(url: string, dir: string): Promise<{ ok: true; path: string } | { ok: false; why: string }> {
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(300_000) });
    if (!res.ok) return { ok: false, why: `That video could not be read back (HTTP ${res.status}).` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4096) return { ok: false, why: `That file is only ${buf.length} bytes, which is not a video.` };
    if (buf.length > 2 * 1024 * 1024 * 1024) return { ok: false, why: "That video is larger than this renderer accepts." };
    const path = join(dir, `src_${randomUUID()}.bin`);
    await writeFile(path, buf);
    return { ok: true, path };
  } catch (e) {
    return { ok: false, why: `That video could not be fetched (${(e as Error).message}).` };
  }
}
import { resolveBrandAccess } from "@/backend/brand-access";
import { rateLimit, clientKey } from "@/backend/guard";
import { voiceConfigured } from "@/backend/voice";
import { enqueueStudioProduction } from "@/backend/video-jobs";
import { ACTION_COST_ACU } from "@/backend/wallet";
import { isTransitionKind } from "@/backend/video-compose";
import { TRANSITION_KINDS, normaliseKeyframes } from "@/shared/video-timeline";
import { musicHostAllowed, musicRefusal } from "@/shared/video-music";

// THE VIDEO STUDIO — the customer-facing contract.
//
// One route, action-dispatched, exactly like `video/jobs` next door, so the
// studio does not introduce a second convention for the same kind of work.
//
//   POST { action:"capability" }                                → what this build can do
//   POST { action:"create",   brandId, mode, brief, ... }       → a production
//   POST { action:"list",     brandId }
//   POST { action:"get",      brandId, projectId }              → project + scenes + budget
//   POST { action:"storyboard", brandId, projectId, scenes[] }  → write the scenes
//   POST { action:"scene",    brandId, projectId, sceneId, patch } → change ONE scene
//   POST { action:"plan",     brandId, projectId }              → route + cost, spends nothing
//   POST { action:"authorise",brandId, projectId, acu }         → set the spend ceiling
//   POST { action:"produce",  brandId, projectId }              → one pass of real work
//   POST { action:"timeline", brandId, projectId }              → the edit timeline
//   POST { action:"saveTimeline", brandId, projectId, timeline, revision }
//   POST { action:"delete",   brandId, projectId }              → erase it and its scenes
//
// EVERY action takes `brandId` and goes through `resolveBrandAccess`, which
// authenticates and then checks this caller owns that brand. Tenant isolation is
// enforced twice over — here, and again inside every function in
// `video-projects.ts`, which returns null for a brand mismatch.
//
// `plan` SPENDS NOTHING. It routes, costs and reports, so a customer always sees
// the price before anything is authorised. `produce` is the only action that
// does work, and even that reserves against the production's own authorisation
// before it starts and releases what it did not use.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_SCENES_PER_WRITE = 400;

export async function POST(req: NextRequest) {
  const rl = rateLimit(clientKey(req, "video-studio"), 120, 60_000, Date.now());
  if (!rl.ok) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });
  }

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await req.json();
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const s = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  const n = (k: string) => (typeof body[k] === "number" && Number.isFinite(body[k] as number) ? (body[k] as number) : undefined);
  const action = s("action");

  // The one action that needs no brand: what can this deployment do at all?
  if (action === "capability") {
    const cap = await renderCapability();
    return NextResponse.json({
      // UNCHANGED MEANING: "can this node run ffmpeg itself". Other callers read
      // it and it keeps saying exactly what it always said.
      canRender: cap.canRender,
      // WHERE a production would be finished — local, worker, or nowhere. The
      // page needs the three-way answer, because "no ffmpeg here" and "no way to
      // finish this video" are different facts and only one of them is a dead
      // end for the customer.
      renderVia: cap.via,
      canProduce: cap.canRender || cap.via === "worker",
      why: cap.why,
      modes: PRODUCTION_MODES.map((m) => ({ mode: m, available: modeBuildable(m), phase: modePhase(m) })),
      buildableModes: BUILDABLE_MODES,
      // WHAT CAN ACTUALLY RUN, which is not a constant: premium generative
      // footage joins the list exactly when the video gateway has a key. The
      // page reads this rather than carrying a hardcoded sentence about premium.
      executableMethods: executableMethods(),
      premium: premiumAvailability(),
      prices: priceCatalogue(),
      // WHETHER A PRODUCTION CAN SPEAK. Without this the page cannot tell the
      // customer the truth about narration: scene length is MEASURED from the
      // audio when there is a voice and ESTIMATED from the word count when
      // there is not, and those are different products.
      narration: {
        available: voiceConfigured(),
        why: voiceConfigured()
          ? "Scenes are narrated for real and their length is measured from the audio."
          : "No voice is connected, so scenes are rendered silent and their length is estimated from the word count.",
        acuPer1000Chars: ACTION_COST_ACU.voice,
      },
    });
  }

  const access = await resolveBrandAccess(req, s("brandId"));
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });
  const brandId = s("brandId");

  switch (action) {
    case "create": {
      const mode = s("mode") as ProductionMode;
      const created = await createProject({
        brandId,
        orgId: s("orgId") || brandId,
        title: s("title"),
        mode,
        brief: s("brief"),
        briefSource: (s("briefSource") || "typed") as "typed",
        language: s("language") || "en",
        aspect: (s("aspect") || "16:9") as "16:9",
        quality: (s("quality") || "1080p") as "1080p",
        fps: (n("fps") || 30) as 30,
        targetSeconds: n("targetSeconds"),
        qualityMode: (s("qualityMode") || "economy") as "economy",
        // Premium is opt-in, here as everywhere. A missing field is a NO.
        premiumAuthorised: body.premiumAuthorised === true,
        autoApprove: body.autoApprove === true,
        // Opt OUT, matching the model: only an explicit `false` turns captions
        // off, so a caller that does not know about the field still gets them.
        captions: body.captions !== false,
        musicUrl: typeof body.musicUrl === "string" ? body.musicUrl : undefined,
        authorisedAcu: n("authorisedAcu"),
      });
      if (!created.ok) return NextResponse.json({ error: created.error }, { status: 400 });
      return NextResponse.json({ project: created.project, frame: projectFrame(created.project) });
    }

    case "list":
      return NextResponse.json({ projects: await listProjects(brandId, n("limit") || 50) });

    case "get": {
      const p = await getProject(s("projectId"), brandId);
      if (!p) return NextResponse.json({ error: "No such production." }, { status: 404 });
      return NextResponse.json({
        project: p,
        frame: projectFrame(p),
        scenes: await listScenes(p.id, brandId),
        budget: budgetReport(p),
      });
    }

    case "storyboard": {
      const p = await getProject(s("projectId"), brandId);
      if (!p) return NextResponse.json({ error: "No such production." }, { status: 404 });
      const raw = Array.isArray(body.scenes) ? (body.scenes as unknown[]) : [];
      if (!raw.length) return NextResponse.json({ error: "A storyboard needs at least one scene." }, { status: 400 });
      if (raw.length > MAX_SCENES_PER_WRITE) {
        return NextResponse.json({ error: `A storyboard may hold up to ${MAX_SCENES_PER_WRITE} scenes in one write.` }, { status: 400 });
      }
      // The scene fields are CUSTOMER TEXT. They are stored as data and reach the
      // renderer only as a file path or subtitle text — never a command line.
      //
      // WITH ONE EXCEPTION, AND IT IS CHECKED: `transition` selects an ffmpeg
      // `xfade` name, so it is the one scene field that becomes part of a
      // filtergraph. It is validated against `TRANSITION_KINDS` here, exactly as
      // on the scene-patch path — and this door was the one that mattered,
      // because the storyboard mapping builds each scene explicitly and
      // DROPPED the field altogether: the picker on the page would have been
      // silently discarded and every customer who chose a crossfade would have
      // been given a cut.
      const written = await putScenes(p.id, brandId, raw.map((r, i) => {
        const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
        const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
        const num = (k: string, d: number) => (typeof o[k] === "number" && Number.isFinite(o[k] as number) ? (o[k] as number) : d);
        return {
          order: num("order", i),
          objective: str("objective"),
          description: str("description"),
          narration: str("narration"),
          visualPrompt: str("visualPrompt"),
          cameraMove: str("cameraMove") as never,
          cameraMoveWanted: o.cameraMoveWanted === true,
          motion: (str("motion") || "none") as never,
          characters: num("characters", 0),
          speaks: o.speaks === true,
          graphics: o.graphics === true,
          physicalInteraction: o.physicalInteraction === true,
          targetSeconds: num("targetSeconds", 4),
          transition: isTransitionKind(o.transition) ? o.transition : "cut",
          // AND THIS ONE IS THE SAME CLASS AS `transition` ABOVE — a field this
          // explicit mapping would silently drop. Keyframe values become part of
          // an FFmpeg expression, so they go through the one normaliser every
          // crossing uses rather than being trusted here.
          keyframes: normaliseKeyframes(o.keyframes),
          // The one shot the customer wants generated. Authorising premium on
          // the production sets the ceiling; this says WHERE it is spent.
          premiumWanted: o.premiumWanted === true,
          estimatedAcu: 0,
          assetIds: Array.isArray(o.assetIds) ? (o.assetIds as unknown[]).filter((a): a is string => typeof a === "string") : [],
        };
      }));
      if (!written.ok) return NextResponse.json({ error: written.error }, { status: 400 });
      return NextResponse.json({ scenes: written.scenes });
    }

    case "scene": {
      const patchRaw = (body.patch && typeof body.patch === "object" ? body.patch : {}) as Record<string, unknown>;
      // Only fields a customer may set. Status, cost, segment URL and brand are
      // the system's and are not accepted from the wire at any price.
      const allowed = ["objective", "description", "narration", "visualPrompt", "cameraMove", "captionInstruction", "targetSeconds", "transition"];
      const patch: Record<string, unknown> = {};
      for (const k of allowed) if (k in patchRaw) patch[k] = patchRaw[k];

      // THE TRANSITION IS CHECKED AGAINST THE LIST, NOT STORED AS TYPED.
      // It used to be accepted as any string at all, which was harmless only
      // while nothing rendered it: the assembler emitted a hard cut whatever the
      // field said. Now that a transition really is rendered, this value picks an
      // `xfade` name that goes INSIDE a filtergraph, so an unrecognised string is
      // refused here — and `xfadeFor` independently maps only known kinds, so
      // even a value written straight into the store degrades to a cut rather
      // than becoming filter syntax.
      if ("transition" in patch && !isTransitionKind(patch.transition)) {
        return NextResponse.json(
          { error: `"${String(patch.transition)}" is not a transition. Choose one of: ${TRANSITION_KINDS.join(", ")}.` },
          { status: 400 },
        );
      }

      const r = await patchScene(s("projectId"), s("sceneId"), brandId, patch);
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: 404 });
      return NextResponse.json({ scene: r.scene, invalidated: r.invalidated });
    }

    // ---- THE REPURPOSE PASS. Find the shot changes in the customer's own video
    //      and write a storyboard from them. No AI, no provider, no charge
    //      beyond CPU: `detectCuts` scores each frame against the one before it
    //      and `planShots` is arithmetic.
    case "repurpose": {
      const p = await getProject(s("projectId"), brandId);
      if (!p) return NextResponse.json({ error: "No such production." }, { status: 404 });
      if (p.mode !== "repurpose_video") {
        return NextResponse.json({ error: `Only a Repurpose production can be re-cut from a source video. This one is ${p.mode.replace(/_/g, " ")}.` }, { status: 400 });
      }
      const src = typeof body.sourceUrl === "string" && body.sourceUrl ? body.sourceUrl : p.sourceUrl;
      if (!src) return NextResponse.json({ error: "Upload the video you want re-cut first." }, { status: 400 });
      // THE SAME HOST GUARD as the music bed and the generated clip, refused at
      // the door with the reason rather than stored to fail at render time.
      if (!musicHostAllowed(src)) return NextResponse.json({ error: musicRefusal(src) }, { status: 400 });

      const cap = await renderCapability();
      if (!cap.canRender) {
        return NextResponse.json({ error: `The shots can only be found where ffmpeg runs. ${cap.why}` }, { status: 503 });
      }

      const dir = await mkdtemp(join(tmpdir(), "mw-repurpose-"));
      try {
        const got = await fetchSourceForCuts(src, dir);
        if (!got.ok) return NextResponse.json({ error: got.why }, { status: 400 });
        const probe = await probeFile(got.path);
        if (!probe || probe.durationSec <= 0) {
          return NextResponse.json({ error: "That file could not be read as a video." }, { status: 400 });
        }
        const cuts = await detectCuts(got.path, typeof body.threshold === "number" ? body.threshold : 0.3);
        if (cuts === null) {
          return NextResponse.json({ error: "The shot changes in that video could not be measured." }, { status: 422 });
        }
        const shots = planShots(cuts, probe.durationSec, {
          minSeconds: typeof body.minSeconds === "number" ? body.minSeconds : undefined,
          maxSeconds: typeof body.maxSeconds === "number" ? body.maxSeconds : undefined,
          maxShots: MAX_SCENES_PER_WRITE,
        });
        if (!shots.length) {
          return NextResponse.json({ error: "No usable shots could be read from that video." }, { status: 422 });
        }

        const written = await putScenes(p.id, brandId, shots.map((sh, i) => ({
          order: i,
          objective: `Shot ${i + 1}`,
          description: `${sh.seconds.toFixed(1)}s from ${sh.startSeconds.toFixed(1)}s into the source`,
          narration: "",
          visualPrompt: "",
          cameraMove: "hold" as never,
          cameraMoveWanted: false,
          motion: "none" as never,
          characters: 0, speaks: false, graphics: false, physicalInteraction: false,
          targetSeconds: sh.seconds,
          sourceStartSeconds: sh.startSeconds,
          transition: "cut",
          estimatedAcu: 0,
          assetIds: [],
        })));
        if (!written.ok) return NextResponse.json({ error: written.error }, { status: 400 });

        // The source is REMEMBERED on the production, so producing it later does
        // not need the customer to supply the URL a second time.
        await patchProject(p.id, brandId, { sourceUrl: src });
        return NextResponse.json({
          ok: true,
          sourceSeconds: Math.round(probe.durationSec * 100) / 100,
          cuts,
          shots,
          scenes: written.scenes.length,
          summary: shotSummary(shots, cuts),
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    case "plan": {
      const p = await getProject(s("projectId"), brandId);
      if (!p) return NextResponse.json({ error: "No such production." }, { status: 404 });
      const scenes = await listScenes(p.id, brandId);
      if (!scenes.length) return NextResponse.json({ error: "This production has no scenes yet." }, { status: 400 });

      const routing = routeProduction(routingInputFor(scenes), {
        available: EXECUTABLE_METHODS,
        quality: p.qualityMode,
        premiumAuthorised: p.premiumAuthorised,
        remainingBudgetAcu: Math.max(0, p.budget.authorisedAcu - p.budget.actualAcu - p.budget.reservedAcu),
      });
      const methods: Record<string, never> = {};
      for (const d of routing.decisions) if (d.outcome === "routed" && d.sceneId) (methods as Record<string, unknown>)[d.sceneId] = d.method;
      // The quality travels with the plan, or the number the customer is shown
      // before authorising is not the number they would be charged.
      const estimate = estimateProduction({
        scenes: costInputFor(scenes, methods, p.quality),
        planningCalls: 0,
        quality: p.quality,
      });
      return NextResponse.json({
        routing: {
          byMethod: routing.byMethod,
          premiumShare: routing.premiumShare,
          blocked: routing.blocked,
          awaitingApproval: routing.awaitingApproval,
          decisions: routing.decisions.map((d) => ({
            sceneId: d.sceneId, outcome: d.outcome,
            method: "method" in d ? d.method : null,
            costAcu: "costAcu" in d ? d.costAcu : 0,
            why: d.why,
          })),
        },
        estimate,
        fits: fitsAuthorisation(estimate, p.budget),
        // Said plainly, because the customer is about to be asked for money.
        spent: "Planning costs nothing. No ACUs have been charged or held by this request.",
      });
    }

    case "authorise": {
      const acu = n("acu");
      if (acu === undefined || acu < 0) return NextResponse.json({ error: "acu is required." }, { status: 400 });
      const r = await authorise(s("projectId"), brandId, acu);
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 });
      return NextResponse.json({ budget: r.budget });
    }

    case "produce": {
      const p = await getProject(s("projectId"), brandId);
      if (!p) return NextResponse.json({ error: "No such production." }, { status: 404 });

      // CAN THIS NODE RENDER AT ALL? If not, but a worker is connected, the
      // production is QUEUED rather than refused — the customer's answer is
      // "it is being made", not "it is impossible". This is the whole point of
      // renderCapability's third answer: a web deployment has no ffmpeg and
      // never will, and saying so as a failure described the wrong thing.
      const cap = await renderCapability();
      if (!cap.canRender) {
        if (cap.via === "worker") {
          const queued = await enqueueStudioProduction({ brandId, projectId: p.id });
          if (!queued.ok) return NextResponse.json({ error: queued.error }, { status: 409 });
          return NextResponse.json({
            status: "queued",
            jobId: queued.job?.id,
            // An ALREADY-queued production is not an error and not a second job.
            // Two workers rendering one production would both bill it.
            existing: Boolean(queued.existing),
            message: queued.existing
              ? "This production is already in the render queue — the same job, not a second one. Nothing extra has been charged."
              : "Queued for the render worker. Nothing has been charged yet: each scene is billed as it renders, never beyond the ceiling you authorised.",
            budget: budgetReport(p),
          }, { status: 202 });
        }
        return NextResponse.json({
          status: "blocked",
          reason: "no_renderer",
          message: cap.why,
          budget: budgetReport(p),
        }, { status: 409 });
      }

      const out = await produce({
        brandId, projectId: p.id, maxScenes: n("maxScenes"),
        // NARRATION IS ON for a real customer request, and the caller is carried
        // across so the staff-exemption rule is the platform's one rule rather
        // than a fifth answer invented here. `narrate` is explicit rather than
        // implied by having a caller: a paid provider call should be something a
        // door asked for, not something it got because it happened to be signed in.
        narrate: true,
        spender: access,
      });
      // A hand-off is a SUCCESS. 202 says "more to do", not "something broke".
      const status = out.status === "completed" ? 200
        : out.status === "rendered_scenes" ? 202
        : out.status === "paused_for_funds" ? 402
        : out.status === "blocked" ? 409
        : 500;
      return NextResponse.json({ ...out, budget: budgetReport((await getProject(p.id, brandId)) || p) }, { status });
    }

    case "timeline": {
      const p = await getProject(s("projectId"), brandId);
      if (!p) return NextResponse.json({ error: "No such production." }, { status: 404 });
      const stored = await getTimeline(p.id, brandId);
      // A production that has never been edited has no stored timeline, so one is
      // derived from the scenes rather than returning nothing.
      return NextResponse.json({
        timeline: stored || timelineFromScenes(p, await listScenes(p.id, brandId)),
        revision: p.revision,
        stored: Boolean(stored),
      });
    }

    case "saveTimeline": {
      const rev = n("revision");
      if (rev === undefined) return NextResponse.json({ error: "revision is required, so a concurrent edit is never overwritten." }, { status: 400 });
      const r = await putTimeline(s("projectId"), brandId, body.timeline, rev);
      if (!r.ok) return NextResponse.json({ error: r.error, errors: r.errors }, { status: 409 });
      return NextResponse.json({ timeline: r.timeline, revision: r.revision, warnings: r.warnings });
    }

    case "settings": {
      const p = await getProject(s("projectId"), brandId);
      if (!p) return NextResponse.json({ error: "No such production." }, { status: 404 });
      const patch: Record<string, unknown> = {};
      if (s("title")) patch.title = s("title");
      if (typeof body.autoApprove === "boolean") patch.autoApprove = body.autoApprove;
      if (typeof body.captions === "boolean") patch.captions = body.captions;
      if ("musicUrl" in body) {
        // Refused AT THE DOOR with a reason, not stored and silently dropped at
        // render time. An empty string is how a customer removes the bed.
        const m = body.musicUrl;
        if (m === "" || m === null) patch.musicUrl = undefined;
        else if (!musicHostAllowed(m)) return NextResponse.json({ error: musicRefusal(m) }, { status: 400 });
        else patch.musicUrl = String(m);
      }
      // Turning premium ON is an explicit act and nothing else here may do it.
      if (typeof body.premiumAuthorised === "boolean") patch.premiumAuthorised = body.premiumAuthorised;
      const r = await patchProject(p.id, brandId, patch);
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 });
      return NextResponse.json({ project: r.project });
    }

    case "delete": {
      const r = await deleteProject(s("projectId"), brandId);
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: 404 });
      return NextResponse.json({ deleted: true, deletedScenes: r.deletedScenes });
    }

    default:
      return NextResponse.json({ error: `Unknown action "${action}".` }, { status: 400 });
  }
}
