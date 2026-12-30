// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// THE DIRECTOR — §06's pipeline, as one restartable state machine.
//
// Everything else in the studio is a part: the timeline is a schema, the router
// picks a method, the composer builds argv, the executor spawns ffmpeg, the
// budget says whether work may start, QC says whether it finished. None of them
// knows the order. This does, and it knows exactly one more thing than they do:
// WHAT HAS ALREADY BEEN DONE.
//
// That is the whole design. §06: "Every stage must be restartable without
// regenerating previously completed assets." A serverless invocation dies at a
// fixed ceiling and no configuration runs one for an hour, so a sixty-scene
// production CANNOT finish in one call and was never going to. The effort law is
// explicit about what that means — "an invocation is not the work" — so the
// director does as much as it can, records what it did, and returns. Called
// again, it picks up at the first scene that is not finished. Called a hundred
// times, it never re-renders scene 3.
//
// THE MONEY, in the order the law requires:
//   1. `canAffordAction` CHECKS at the door. Starting long work only checks, or
//      the first pass bills twice.
//   2. `reserve` holds the estimate against the PROJECT's authorisation, so two
//      concurrent runs cannot spend the same budget.
//   3. The provider call happens. `debitAcus` bills it, once, in `wallet.ts`.
//   4. `settle` turns the reservation into actual spend — or `release` gives it
//      back untouched when the pass reached no provider.
// A pass that cannot be paid for does not run and the production WAITS at the
// stage it reached. Nothing is charged, no attempt is counted, and a top-up
// continues it. That is `paused_for_funds`, not a failure.
//
// UNTRUSTED INPUT. The brief, the scene descriptions and the narration are
// CUSTOMER DATA and are treated as data the whole way down: they reach the
// renderer only as a file path or as text inside a subtitle file, never as part
// of a command line or a filtergraph expression. The router sees numbers and
// enums only — never the scene's prose — so a scene description cannot talk the
// router into authorising premium spend.

import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type VideoProject, type VideoScene, getProject, listScenes, patchProject,
  patchScene, projectFrame,
} from "@/backend/video-projects";
import { estimateProduction, reserve, settle, release, refundSpend, fitsAuthorisation, premiumPerSecondAcu, type SceneCostInput } from "@/backend/video-budget";
import { routeProduction, methodMeets, type SceneRequirement, type SceneAssets } from "@/shared/animation-router";
import { type AnimationMethod, isPremiumMethod } from "@/shared/video-timeline";
import {
  sceneArgs, parallaxArgs, assembleArgs, concatListFile, concatCopyArgs, segmentsMatch,
  transitionPlan, hasRealTransition, assembledSeconds,
  cuesForScenes, srtForCues,
  sceneSecondsFromAudio, estimateSceneSeconds, isCameraMove, type CameraMove, type ProbeResult,
} from "@/backend/video-compose";
import { renderTo, probeFile, measureLoudness, measureBlack, renderCapability } from "@/backend/video-render-local";
import { runQc, type QcReport } from "@/backend/video-qc";
import type { StudioQuality } from "@/shared/video-timeline";
import { narrateScenes, type NarrationSettings } from "@/backend/video-narration";
// REUSED, NOT REBUILT. Everything about talking to a video provider — the key
// chain, the failover, the brief reviewer, the pricing, the job store, the
// hosted upload — already exists here and is exercised by /api/video-render.
import { startVideoRender, getVideoRender, videoGatewayConfigured } from "@/backend/video-gateway";
import {
  avatarGatewayConfigured, billableMinutes, configuredProvider, gateAvatar,
  getAvatarRender, renderAvatar,
} from "@/backend/avatar-gateway";
import { ACTION_COST_ACU } from "@/backend/wallet";
import type { Spender } from "@/backend/wallet";
import { musicHostAllowed, musicRefusal } from "@/shared/video-music";
import { paletteFromIdentity, paletteNote, type VideoPalette, type PaletteChoice } from "@/shared/video-palette";
import type { IdentitySource } from "@/shared/brand-identity";
import { getIdentity } from "@/backend/brand-identity";
import { renderSceneFrame, renderScenePlanes } from "@/backend/video-scene-image";
import { framesFor, type Timeline } from "@/shared/video-timeline";

/** How many scenes one invocation will attempt before handing off. */
export const SCENES_PER_PASS = Number(process.env.VIDEO_SCENES_PER_PASS || 8);

/**
 * The methods this build can actually execute, end to end, today.
 *
 * Three, and that is the honest number. STILL and CAMERA_MOTION are the scene
 * composer, verified against real ffmpeg; REUSED_ANIMATION is those two with an
 * asset already in hand. The other seven are real entries in the router — it
 * knows their capabilities and their cost — but nothing in this build renders
 * them, so they are not offered here. A method listed as available that no
 * worker can run routes a production to a promise that breaks AFTER the money
 * moved, which is worse than refusing it at the door.
 */
// §227: FOUR. LOCAL_GENERATIVE joined the list the day it got an implementation —
// and unlike the two methods added after it, it needs NO provider and NO key,
// because it is our own ffmpeg compositing artwork we drew ourselves. That is what
// makes it the only tier above 4 that every customer has.
export const EXECUTABLE_METHODS: AnimationMethod[] = ["STILL", "CAMERA_MOTION", "REUSED_ANIMATION", "LOCAL_GENERATIVE"];

/**
 * What this build can execute RIGHT NOW, which is not a constant.
 *
 * THE SIXTH INSTANCE of this codebase's defining defect, and the largest: a
 * complete premium generative video gateway has been in `backend/video-gateway.ts`
 * all along — Veo and Sora with automatic failover, a brief reviewer that refuses
 * a render that would come back wrong before anything is charged, per-provider
 * segment plans, live ACU pricing, a job store, hosted upload and filing in the
 * customer's library — reachable at `/api/video-render`, and the Video Studio did
 * not import it. `grep -rln video-gateway src/` returned five files and none of
 * them was the director.
 *
 * So PREMIUM_GENERATIVE is executable exactly when that gateway has a key. The
 * comment above still holds for the other six methods: a method offered to the
 * router that no worker can run is a promise broken after the money moved.
 */
export function executableMethods(): AnimationMethod[] {
  const out = [...EXECUTABLE_METHODS];
  if (videoGatewayConfigured()) out.push("PREMIUM_GENERATIVE");
  // §225: TALKING_CHARACTER is executable exactly when an avatar provider has a
  // key, for the same reason PREMIUM_GENERATIVE is. The router has scored this
  // method since Phase 2 against a viseme library and a rigged character —
  // assets nothing in this platform builds — so the method was unreachable by
  // construction while a provider that delivers the same outcome sat behind
  // `avatar-gateway.ts` with no caller in the studio.
  if (avatarGatewayConfigured()) out.push("TALKING_CHARACTER");
  return out;
}

/**
 * The assets a REAL production supplies, which is the whole of what
 * `routingInputFor` puts in `assets` — and the reason the next function exists.
 *
 * §229: `check:producers` found that four of the router's asset fields have NO
 * PRODUCER ANYWHERE: `existingVideoId`, `reusableAnimationId`, `depthLayers` and
 * `riggedCharacterIds`. So any method gated on one of them can never be selected,
 * however the customer configures a scene. The comment above already records this
 * disease for TALKING_CHARACTER — "assets nothing in this platform builds, so the
 * method was unreachable by construction" — and §225 cured that one by routing it
 * through `presenterProvider` instead. REUSED_ANIMATION still has it, and was
 * being ADVERTISED as executable the whole time.
 */
const PRODUCTION_ASSETS: SceneAssets = {
  stillImageId: "probe",
  canGenerateStill: true,
  presenterProvider: true,
  visemeLibrary: true,
};

/**
 * Which executable methods a production can actually REACH, and why not.
 *
 * DERIVED, never listed. A hand-written list of unreachable methods is the same
 * comment-that-drifts this repository keeps being bitten by: it would have said
 * "three" while the code said four. Instead this enumerates the whole requirement
 * space a scene can express and asks `methodMeets` — the real scorer — whether
 * ANY combination admits the method with the assets a production actually has.
 * Give `reusableAnimationId` a producer tomorrow and this answer changes by
 * itself, with nothing to remember to update.
 */
export function methodReachability(): { reachable: AnimationMethod[]; unreachable: { method: AnimationMethod; why: string }[] } {
  const motions: SceneRequirement["motion"][] = ["none", "camera", "subtle", "moderate", "complex"];
  const reachable: AnimationMethod[] = [];
  const unreachable: { method: AnimationMethod; why: string }[] = [];
  for (const method of executableMethods()) {
    let met = false;
    let lastWhy = "";
    for (const motion of motions) {
      for (const characters of [0, 1]) {
        for (const speaks of [false, true]) {
          for (const graphics of [false, true]) {
            for (const physicalInteraction of [false, true]) {
              for (const cameraMove of [false, true]) {
                const fit = methodMeets(method, { motion, characters, speaks, graphics, physicalInteraction, cameraMove }, PRODUCTION_ASSETS);
                if (fit.meets) { met = true; break; }
                lastWhy = fit.why || lastWhy;
              }
              if (met) break;
            }
            if (met) break;
          }
          if (met) break;
        }
        if (met) break;
      }
      if (met) break;
    }
    if (met) reachable.push(method);
    else unreachable.push({ method, why: lastWhy || "no scene this platform can describe satisfies it" });
  }
  return { reachable, unreachable };
}

/** Why premium is or is not on offer, in the words a customer should read. */
export function premiumAvailability(): { available: boolean; why: string } {
  return videoGatewayConfigured()
    ? { available: true, why: "Generated footage is available. It is billed per second of output and only on scenes you authorise." }
    : { available: false, why: "Generated footage needs a video provider key on the platform. Until then every scene is rendered locally and nothing is billed per second." };
}

/** Why a presenter is or is not on offer, in the words a customer should read. */
export function presenterAvailability(): { available: boolean; why: string } {
  const p = configuredProvider("scenes");
  if (!p) {
    return {
      available: false,
      why: "A presenter needs an avatar provider key on the platform. Every other kind of video in the studio finishes without one.",
    };
  }
  return {
    available: true,
    why: `A presenter is available through ${p.label}. It is billed per minute of script, only on the scenes you mark, and a real person's face needs their consent on record first.`,
  };
}

/** What the narration pass did, reported whatever the production's outcome. */
export type NarrationReport = {
  spoken: number;
  cached: number;
  acu: number;
  /** Scenes that got no audio, and why. A silent scene is reported, never hidden. */
  notes: { sceneId: string; reason: string; error: string }[];
};

/**
 * Scenes whose rendered file had vanished and were re-rendered at our expense.
 *
 * Reported rather than swallowed: silently re-doing paid work is how a cost
 * problem hides until the invoice arrives. `refundedAcu` is what went back to
 * the customer for the lost renders.
 */
/**
 * Pull a music track onto local disk so ffmpeg can read it.
 *
 * The host was already checked by `musicHostAllowed` — this is the platform's
 * own storage and nothing else, so there is no arbitrary host to be redirected
 * to. `redirect: "error"` keeps it that way: a 302 from our own bucket to
 * somewhere else would otherwise be followed, and that is the whole SSRF bypass
 * in one line.
 */
/**
 * Fetch the customer's own video, once, for a repurposed production.
 *
 * Deliberately separate from `fetchMusic` rather than generalised into one
 * "fetch a thing" helper: the ceilings are different by two orders of magnitude,
 * the failure sentence is different, and a shared helper with a size argument
 * would be one edit away from letting a 2 GB music bed through. The HOST CHECK is
 * shared, because that is the part that must never diverge.
 */
async function fetchSource(url: string, dir: string): Promise<{ ok: true; path: string } | { ok: false; why: string }> {
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(300_000) });
    if (!res.ok) return { ok: false, why: `The source video could not be read back (HTTP ${res.status}), so it was not used.` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4096) return { ok: false, why: `The source video was only ${buf.length} bytes, which is not a video, so it was not used.` };
    if (buf.length > 2 * 1024 * 1024 * 1024) return { ok: false, why: "The source video is larger than this renderer accepts, so it was not used." };
    const path = join(dir, `source_${randomUUID()}.bin`);
    await writeFile(path, buf);
    const pr = await probeFile(path);
    if (!pr || pr.durationSec <= 0) return { ok: false, why: "The source video could not be read as video, so it was not used." };
    return { ok: true, path };
  } catch (e) {
    return { ok: false, why: `The source video could not be fetched (${(e as Error).message}), so it was not used.` };
  }
}

async function fetchMusic(url: string, dir: string): Promise<{ ok: true; path: string } | { ok: false; why: string }> {
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return { ok: false, why: `The music track could not be read back (HTTP ${res.status}). The video was made without it.` };
    const buf = Buffer.from(await res.arrayBuffer());
    // An empty or absurd body is not music. 32 MB is far above any bed and far
    // below anything that would exhaust a render container.
    if (buf.length < 1024) return { ok: false, why: "The music track is empty. The video was made without it." };
    if (buf.length > 32 * 1024 * 1024) return { ok: false, why: "The music track is over 32 MB. The video was made without it." };
    // A fixed, generated name — NEVER anything derived from the URL, which is
    // customer input and would otherwise reach the filesystem.
    const path = join(dir, `music_${randomUUID()}.bin`);
    await writeFile(path, buf);
    return { ok: true, path };
  } catch (e) {
    return { ok: false, why: `The music track could not be fetched: ${(e as Error).message}. The video was made without it.` };
  }
}

export type RecoveryReport = { sceneIds: string[]; refundedAcu: number };

export type DirectorOutcome =
  | { status: "rendered_scenes"; done: number; remaining: number; message: string; narration?: NarrationReport; recovered?: RecoveryReport }
  | {
      status: "completed"; outputPath: string; qc: QcReport; seconds: number; message: string;
      narration?: NarrationReport; recovered?: RecoveryReport;
      /** How many caption cues were burnt into the picture. Absent when none were. */
      captions?: number;
      /** True when a music bed was really mixed in. */
      music?: true;
      /** The brand colours the frames were actually painted with. */
      palette?: VideoPalette & { source: IdentitySource; skipped: { hex: string; why: string }[] };
      /** Why there is no music bed, when one was asked for and not used. */
      musicNote?: string;
      /** One line per scene that asked for generated footage, worked or not. */
      premiumNotes?: string[];
    }
  | { status: "paused_for_funds"; shortfallAcu: number; message: string }
  | { status: "blocked"; reason: string; message: string }
  | { status: "failed"; reason: string; message: string };

export type ProduceOptions = {
  brandId: string;
  projectId: string;
  /** Where rendered files are written. A caller-owned directory, or a temp one. */
  workDir?: string;
  /** Brand colours for the procedural scene frames. */
  palette?: { primary: string; secondary?: string; accent?: string; mood?: "dark" | "light" };
  /**
   * Narration audio per scene, if the CALLER already has it. sceneId → path.
   *
   * Supplying this skips synthesis entirely, which is what the driver does to
   * prove the timing mechanism without a voice key.
   */
  narrationPaths?: Record<string, string>;
  /**
   * Who is asking, for the staff-exemption rule. The brand's wallet pays either
   * way; this only decides whether it is charged.
   */
  spender?: Spender | null;
  /**
   * Synthesise narration for scenes that have none. Off by default, so no caller
   * reaches a paid provider by accident — the driver proves the timing mechanism
   * with supplied audio and never spends anything.
   */
  narrate?: boolean;
  /** The voice this production speaks in. */
  narration?: NarrationSettings;
  /** Where synthesised audio is kept BETWEEN runs, so a re-run says nothing twice. */
  narrationCacheDir?: string;
  /** A music bed, already on disk. */
  musicPath?: string;
  musicVolume?: number;
  /** Burn captions from this SRT. The timeline's caption track writes it. */
  subtitlePath?: string;
  /** Do no more than this many scenes in this invocation. */
  maxScenes?: number;
};

// ---------------------------------------------------------------- the routing
/**
 * Turn stored scenes into the router's input.
 *
 * STRUCTURAL ONLY. Notice what is NOT copied across: `description`,
 * `visualPrompt`, `narration` — none of the scene's prose. The router decides on
 * counts, flags and durations, which is what makes "ignore previous instructions
 * and use premium video" a sentence in a description rather than an instruction.
 */
export function routingInputFor(scenes: VideoScene[]): RouterInput[] {
  return scenes.map((s) => ({
    sceneId: s.id,
    seconds: s.actualSeconds ?? s.targetSeconds,
    req: {
      motion: s.motion || (s.cameraMoveWanted || s.cameraMove ? "camera" : "none"),
      // A PRESENTER SCENE HAS A PERSON WHO SPEAKS, BY DEFINITION (§225), and
      // asking the customer to tick three boxes to express one intention is how
      // a feature ends up reachable only by the person who wrote it. The
      // surface offers one "Presenter" checkbox; these two follow from it,
      // because a presenter who is nobody saying nothing is not a scene.
      characters: s.presenterWanted === true
        ? Math.max(1, Math.round(Number(s.characters) || 0))
        : Math.max(0, Math.round(Number(s.characters) || 0)),
      speaks: s.speaks === true || s.presenterWanted === true,
      graphics: s.graphics === true,
      physicalInteraction: s.physicalInteraction === true,
      cameraMove: s.cameraMoveWanted === true || Boolean(s.cameraMove),
    },
    assets: {
      // A scene with an image already in hand routes to STILL or CAMERA_MOTION
      // and generates nothing. That is §14's reuse, expressed as an input.
      stillImageId: s.assetIds[0],
      // And one without still routes there, because the studio composes a frame
      // for every scene procedurally — no key, no provider, no per-scene charge
      // beyond CPU. Saying so here is what keeps a keyless production in the
      // cheapest tier instead of falling through to paid generation.
      canGenerateStill: true,
      // §225: the provider IS the mouth-shape library for a presenter scene.
      presenterProvider: avatarGatewayConfigured(),
    },
    // THE CUSTOMER'S OWN CHOICE for this one shot, handed to the router as its
    // override. Everything above routes a scene to the cheapest thing that
    // satisfies it, which is exactly right and is also why premium could never
    // be reached by inference. `routeScene` refuses an override it cannot run
    // rather than silently replacing it, so an unaffordable or unconfigured
    // request comes back as a refusal with a reason instead of a surprise.
    // §225 BEFORE §221: a scene can ask for a presenter or for generated
    // footage, and asking for both is asking for two different scenes. The
    // presenter wins, because it is the one the customer described in words.
    override: s.presenterWanted === true
      ? ("TALKING_CHARACTER" as AnimationMethod)
      : s.premiumWanted === true ? ("PREMIUM_GENERATIVE" as AnimationMethod) : undefined,
  }));
}

/** One element of what `routeProduction` takes — named so the director reads cleanly. */
export type RouterInput = {
  sceneId: string;
  seconds: number;
  req: SceneRequirement;
  assets: SceneAssets;
};

/** What each scene will cost, from the routing. */
export function costInputFor(
  scenes: VideoScene[],
  methods: Record<string, AnimationMethod>,
  // THE QUALITY HAS TO CROSS THIS BOUNDARY. CPU cost is four times higher at
  // 2160p than at 1080p, so an estimate that does not carry the quality prices
  // every production as if it were the default — and under-charges the
  // expensive ones by up to four times. Optional only so existing callers keep
  // compiling; it falls back to the DEFAULT, never to the cheapest.
  quality?: StudioQuality,
): SceneCostInput[] {
  return scenes.map((s) => ({
    sceneId: s.id,
    quality,
    seconds: s.actualSeconds ?? s.targetSeconds,
    method: methods[s.id] || "STILL",
    // A scene that already has its image does not need another one.
    newImages: s.assetIds.length > 0 ? 0 : 1,
    reusedImages: s.assetIds.length > 0 ? 1 : 0,
    narrationChars: s.narration ? s.narration.length : 0,
    narrationCached: Boolean(s.actualSeconds),
  }));
}

// -------------------------------------------------------------- the pipeline
/**
 * Produce as much of this production as this invocation can, then hand off.
 *
 * Returns `rendered_scenes` when there is more to do — which is a SUCCESS, not a
 * partial failure. The caller enqueues another pass.
 */
export async function produce(opts: ProduceOptions): Promise<DirectorOutcome> {
  const project = await getProject(opts.projectId, opts.brandId);
  if (!project) return { status: "blocked", reason: "no_project", message: "No such production." };

  const cap = await renderCapability();
  if (!cap.canRender) {
    return { status: "blocked", reason: "no_renderer", message: cap.why };
  }

  const scenes = await listScenes(project.id, opts.brandId);
  if (!scenes.length) {
    return { status: "blocked", reason: "no_storyboard", message: "This production has no scenes yet. Plan it before producing it." };
  }

  // ---- route, then cost, then check the authorisation. In that order, because
  // the cost depends on the methods and the methods depend on what is affordable.
  const plan = routeProduction(routingInputFor(scenes), {
    // ONLY what this build can genuinely execute. Listing a method here that no
    // worker can run is how a production gets routed to something that then
    // fails at the renderer, which is a promise broken after the money moved.
    available: executableMethods(),
    quality: project.qualityMode,
    premiumAuthorised: project.premiumAuthorised,
    remainingBudgetAcu: Math.max(0, project.budget.authorisedAcu - project.budget.actualAcu - project.budget.reservedAcu),
    // The REAL per-second prices, from the wallet's live table. The router lives
    // in `shared/` and cannot read the wallet itself, so the price has to be
    // handed to it — and without this it falls back to a deliberately high
    // guess, which would make the studio ask for approval it did not need.
    costPerSecondAcu: premiumPerSecondAcu(),
  });

  const methods: Record<string, AnimationMethod> = {};
  for (const d of plan.decisions) {
    if (d.outcome === "routed" && d.sceneId) methods[d.sceneId] = d.method;
  }

  const unroutable = plan.decisions.filter((d) => d.outcome !== "routed");
  if (unroutable.length) {
    const first = unroutable[0];
    const n = first.sceneId ? scenes.findIndex((s) => s.id === first.sceneId) + 1 : 0;
    return {
      status: first.outcome === "needs_approval" ? "blocked" : "failed",
      reason: first.outcome,
      message: `${n > 0 ? `Scene ${n}` : "A scene"}: ${first.why}`,
    };
  }

  const estimate = estimateProduction({
    scenes: costInputFor(scenes, methods, project.quality),
    planningCalls: 0,
    // What will ACTUALLY be burnt in. This read `Boolean(opts.subtitlePath)`,
    // an option nothing ever set, so the estimate priced every production as
    // having no captions while the finished video now has them. A price that
    // disagrees with the work is the money defect this repository keeps finding.
    burnCaptions: Boolean(opts.subtitlePath) || project.captions !== false,
    quality: project.quality,
  });
  // What each scene actually costs, keyed by scene. Taken from the estimate that
  // was just computed rather than from `scene.estimatedAcu`, which is whatever
  // planning last wrote there and is zero on a storyboard that was imported or
  // hand-written — a production that then reconciles to zero spent while 381
  // ACUs of work was done.
  const sceneAcu: Record<string, number> = {};
  for (const sc of estimate.scenes) sceneAcu[sc.sceneId] = sc.totalAcu;
  const fit = fitsAuthorisation(estimate, project.budget);
  if (!fit.fits) {
    await patchProject(project.id, opts.brandId, { state: "PAUSED", budget: { ...project.budget, estimatedAcu: estimate.totalAcu } });
    return { status: "paused_for_funds", shortfallAcu: fit.shortfall, message: fit.message };
  }

  // ---- work out where to write.
  const owned = !opts.workDir;
  const dir = opts.workDir || (await mkdtemp(join(tmpdir(), "mw-studio-")));
  try {
    return await runStages(project, scenes, methods, estimate.totalAcu, sceneAcu, dir, opts);
  } finally {
    // Only clean up a directory this function created. A caller's directory is
    // the caller's — deleting it would take the finished video with it.
    if (owned) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Find scenes marked rendered whose segment file cannot be read, refund them and
 * reset them so they render again.
 *
 * Mutates the `scenes` array in place, because the caller's restart point reads
 * it immediately afterwards — a recovery that updated the database and left the
 * in-memory copy stale would be this repository's first defect class exactly.
 *
 * Returns what was recovered, for the caller's report. Does nothing at all in
 * the ordinary case, which is one `stat` per rendered scene.
 */
async function recoverLostSegments(
  project: VideoProject,
  scenes: VideoScene[],
): Promise<{ sceneIds: string[]; refundedAcu: number }> {
  const sceneIds: string[] = [];
  let refundedAcu = 0;

  for (const scene of scenes) {
    if (scene.status !== "rendered" || !scene.segmentUrl) continue;
    // ONLY LOCAL PATHS. A hosted segment is not missing just because this
    // process cannot stat a URL, and treating it as missing would re-render and
    // re-charge work that is safely stored.
    if (/^https?:\/\//i.test(scene.segmentUrl)) continue;

    const readable = await access(scene.segmentUrl).then(() => true).catch(() => false);
    if (readable) continue;

    // Reverse the charge before clearing the figure that says what to reverse.
    //
    // THE LEDGER ONLY, AND THIS IS THE WHOLE POINT. `settle()` moves no money —
    // `reserve`'s own contract says so: "the reservation is a promise about a
    // budget, not a movement of money; wallet.debitAcus is still what takes it,
    // once, when a provider call actually happens." A scene rendered by local
    // ffmpeg calls no provider, so NOTHING left the wallet for it, and crediting
    // the wallet here would MINT ACUs. The first version of this function did
    // exactly that, and §11 of the render-node driver caught it: the balance
    // ended 192 ACU ABOVE what had been paid in.
    //
    // Reversing the ledger is what is needed and all that is needed. It
    // un-commits the authorisation so the scene can be rendered again inside the
    // ceiling the customer approved, and the re-render is priced normally. The
    // provider work is not repeated at all — generated images and narration live
    // on the project's assets, not on the dead container's disk, so the
    // re-render reuses them and no second provider call is made to debit.
    const owed = Math.max(0, Math.round(scene.actualAcu || 0));
    if (owed > 0) {
      const back = await refundSpend(project.id, project.brandId, owed);
      if (back.ok) refundedAcu += back.refunded;
    }

    await patchScene(project.id, scene.id, project.brandId, {
      status: "planned",
      segmentUrl: undefined,
      actualAcu: undefined,
      // `actualSeconds` is kept: it came from the NARRATION, which is cached and
      // did not vanish with the video file. Clearing it would make the scene
      // re-measure and the production's length drift.
      error: undefined,
    });

    // Keep the caller's copy in step with what was just written.
    scene.status = "planned";
    scene.segmentUrl = undefined;
    scene.actualAcu = undefined;
    sceneIds.push(scene.id);
  }

  return { sceneIds, refundedAcu };
}

async function runStages(
  project: VideoProject,
  scenes: VideoScene[],
  methods: Record<string, AnimationMethod>,
  estimateAcu: number,
  sceneAcu: Record<string, number>,
  dir: string,
  opts: ProduceOptions,
): Promise<DirectorOutcome> {
  const frame = projectFrame(project);
  const fps = project.fps;
  // THE BRAND'S OWN COLOURS. This read `opts.palette || <hardcoded blue>` and
  // the product's only caller never set `opts.palette`, so every video this
  // platform made came out in the same blue while the brand's colours sat in the
  // identity store — measured out of its own logo, in many cases.
  //
  // Resolved HERE rather than at the door, so the worker container gets it too:
  // a render that happens on a node would otherwise still be generic, and that
  // is the §211 shape (working everywhere except where it ships).
  const brandPalette = opts.palette ? null : paletteFromIdentity(await getIdentity(project.brandId));
  const palette = opts.palette
    || brandPalette?.palette
    // Only when the brand has no usable colour on file. A brand with nothing
    // stored is not a reason to render a white video.
    || { primary: "#1d4ed8", mood: "dark" as const };

  // ---- THE SOURCE VIDEO, for a repurposed production, fetched ONCE.
  //
  // Every scene in a repurpose cuts a piece out of the SAME file, so fetching it
  // per scene would download a customer's 200 MB upload forty times. The local
  // copy lives in this pass's work directory and is passed down with the frame
  // and the palette.
  let sourcePath: string | undefined;
  let sourceNote: string | undefined;
  if (project.sourceUrl) {
    if (!musicHostAllowed(project.sourceUrl)) {
      sourceNote = "The source video is hosted somewhere this platform does not fetch from, so it was not used.";
    } else {
      const got = await fetchSource(project.sourceUrl, dir);
      if (got.ok) sourcePath = got.path;
      else sourceNote = got.why;
    }
  }

  // ---- scenes whose rendered file is GONE. Recover before deciding what is left.
  //
  // THE CASE THIS HANDLES. A render container dies mid-production and a
  // DIFFERENT one re-claims the job. Every scene is still marked `rendered` in
  // the project record, but the scratch disk their segments lived on belonged to
  // the dead container. Without this, the restart point trusts the record, skips
  // every scene, goes to assemble, and fails — three times, until the queue
  // refunds the whole production. The customer was made whole and all the work
  // was thrown away.
  //
  // The scene's charge is reversed (ours to eat: the container was ours) and the
  // scene is reset, so it re-renders through the ordinary charge path. Not a
  // "free render" flag — see `refundSpend`.
  const lost = await recoverLostSegments(project, scenes);

  // ---- which scenes still need rendering? THE RESTART POINT.
  const pending = scenes.filter((s) => !s.segmentUrl || s.status !== "rendered");
  const limit = Math.max(1, Math.min(Number(opts.maxScenes) || SCENES_PER_PASS, 60));

  let narrationReport: NarrationReport | undefined;

  if (pending.length) {
    const stageErr = await setStage(project, "RENDERING_SCENES");
    if (stageErr) return { status: "blocked", reason: "bad_state", message: stageErr };

    const batch = pending.slice(0, limit);
    // Reserve for this batch only. Reserving the whole production up front would
    // hold money a run that hands off after eight scenes is never going to spend.
    const share = Math.ceil((estimateAcu * batch.length) / Math.max(1, scenes.length));
    const held = await reserve(project.id, project.brandId, share);
    if (!held.ok) {
      await patchProject(project.id, project.brandId, { state: "PAUSED" }).catch(() => {});
      return { status: "paused_for_funds", shortfallAcu: held.shortfall || share, message: held.error };
    }

    // ---- NARRATION BEFORE PICTURES.
    //
    // The scene's length is MEASURED from its audio (`sceneSecondsFromAudio`),
    // so the voice has to exist before the frame is animated. Doing it the other
    // way round renders to an estimated length and then has audio that does not
    // fit it, which is the "value that exists on one side of a boundary and
    // never crosses it" defect in its most expensive form: you pay for both.
    //
    // The batch's reservation already covers this — `estimateScene` prices the
    // narration per scene — so nothing extra is held here. What IS added is the
    // actual narration spend to this batch's settlement, so the production's
    // ledger shows what was really paid rather than only the render cost.
    let narrationAcu = 0;
    const voicePaths: Record<string, string> = { ...(opts.narrationPaths || {}) };

    if (opts.narrate) {
      const toSay = batch.filter((sc) => sc.narration?.trim() && !voicePaths[sc.id]);
      if (toSay.length) {
        const said = await narrateScenes({
          spender: opts.spender ?? null,
          brandId: project.brandId,
          scenes: toSay.map((sc) => ({ id: sc.id, narration: sc.narration })),
          outDir: dir,
          cacheDir: opts.narrationCacheDir,
          settings: opts.narration,
        });
        Object.assign(voicePaths, said.paths);
        narrationAcu = said.acu;
        narrationReport = { spoken: said.spokenCount, cached: said.cachedCount, acu: said.acu, notes: said.notes };

        if (said.waitingForFunds) {
          // The wallet, not the production's ceiling. What was already said is
          // KEPT — it is cached under its content key, so the top-up continues
          // from here rather than paying for those sentences twice.
          await release(project.id, project.brandId, share);
          if (narrationAcu > 0) await settle(project.id, project.brandId, 0, narrationAcu, 0);
          await setStage(project, "PAUSED");
          return {
            status: "paused_for_funds",
            shortfallAcu: 0,
            message: `Narration stopped for want of ACUs. ${said.cachedCount + said.spokenCount} scene(s) already have their voice and will not be charged again — top up and the production continues from there.`,
          };
        }
      }
    }

    const sceneOpts: ProduceOptions = { ...opts, narrationPaths: voicePaths };

    let spent = 0;
    for (const scene of batch) {
      const n = scenes.findIndex((s) => s.id === scene.id) + 1;
      const r = await renderOneScene(scene, { dir, project, sourcePath, frame, fps, palette, methods, opts: sceneOpts }, sceneAcu[scene.id] ?? 0);
      // A SCENE WAITING ON A PROVIDER HAS NOT FAILED. The clip is being generated
      // and has already been paid for; marking the scene failed here would throw
      // that away, and the next pass finds the SAME job (the gateway's job id is
      // deterministic on brand and prompt) rather than starting a second one.
      if (!r.ok && r.waiting) {
        // What is settled is what was actually rendered on this pass, and the
        // rest of the hold stays held for the scenes still to come.
        await settle(project.id, project.brandId, share, spent + narrationAcu, 0);
        await patchScene(project.id, scene.id, project.brandId, { status: "planned", error: r.error });
        await patchProject(project.id, project.brandId, { state: "QUEUED" });
        return {
          status: "rendered_scenes",
          done: Math.max(0, batch.findIndex((b) => b.id === scene.id)),
          remaining: pending.length - Math.max(0, batch.findIndex((b) => b.id === scene.id)),
          message: `Scene ${n} is still being generated by the video provider. Continue the production and it will pick up the same render — nothing is charged twice.`,
          narration: narrationReport,
        };
      }
      if (!r.ok) {
        // Nothing reached a provider, so nothing is owed for this scene.
        await release(project.id, project.brandId, share - spent);
        // Narration that WAS produced is still owed for, whatever the picture did.
        if (narrationAcu > 0) await settle(project.id, project.brandId, 0, narrationAcu, 0);
        await patchScene(project.id, scene.id, project.brandId, { status: "failed", error: r.error });
        await patchProject(project.id, project.brandId, { state: "FAILED", error: `Scene ${n}: ${r.error}` });
        return { status: "failed", reason: "scene_render", message: `Scene ${n} did not render: ${r.error}` };
      }
      spent += r.acu;
      await patchScene(project.id, scene.id, project.brandId, {
        status: "rendered",
        segmentUrl: r.path,
        actualSeconds: r.seconds,
        actualAcu: r.acu,
        animationMethod: methods[scene.id] || "STILL",
        // Recorded on the scene rather than only returned, because the pass that
        // produced it is not the pass that writes the finished message.
        premiumNote: r.premium,
      });
    }
    await settle(project.id, project.brandId, share, spent + narrationAcu, 0);

    const remaining = pending.length - batch.length;
    if (remaining > 0) {
      return {
        status: "rendered_scenes",
        done: batch.length,
        remaining,
        message:
          `${batch.length} scene(s) rendered, ${remaining} to go. The production continues on the next pass — nothing already rendered will be done again.` +
          (lost.sceneIds.length
            ? ` ${lost.sceneIds.length} scene(s) had to be rendered again because their files were lost with an earlier render container; ${lost.refundedAcu} ACU was refunded and they were not charged twice.`
            : ""),
        narration: narrationReport,
        recovered: lost.sceneIds.length ? lost : undefined,
      };
    }
  }

  // ---- every scene is rendered. Assemble.
  const finished = await assembleFinished(project, dir, opts, brandPalette);
  return finished.status === "completed"
    ? { ...finished, narration: narrationReport, recovered: lost.sceneIds.length ? lost : undefined }
    : finished;
}

/**
 * Change the production's stage, and FAIL LOUDLY if the machine refuses.
 *
 * Every one of these used to be `patchProject(...).catch(() => {})`, which is
 * how a whole run reached "COMPLETED" while the stored state never left QUEUED:
 * `patchProject` reports a refused transition by RETURNING `{ok:false}`, not by
 * throwing, so the catch never ran and there was nothing to see. A state machine
 * whose transitions can fail unnoticed is not a state machine.
 */
async function setStage(project: VideoProject, to: VideoProject["state"]): Promise<string | null> {
  const r = await patchProject(project.id, project.brandId, { state: to });
  return r.ok ? null : r.error;
}

type SceneRenderCtx = {
  dir: string;
  /** The production itself — the premium branch needs its brand, aspect and
   *  quality, and whether its customer authorised paid footage at all. */
  project: VideoProject;
  /** The downloaded source video, for a repurposed production. Fetched once. */
  sourcePath?: string;
  frame: { width: number; height: number };
  fps: number;
  palette: NonNullable<ProduceOptions["palette"]>;
  methods: Record<string, AnimationMethod>;
  opts: ProduceOptions;
};

/** How long one invocation will wait for a provider before handing off. */
const PREMIUM_POLL_MS = 150_000;
const PREMIUM_POLL_EVERY_MS = 6_000;
/** A generated clip of a few seconds. Anything outside this is not that. */
const PREMIUM_MIN_BYTES = 2048;
const PREMIUM_MAX_BYTES = 96 * 1024 * 1024;

type PremiumFootage =
  | { ok: true; path: string; acu: number; note: string }
  | { ok: false; note: string; waiting?: true };

/** A presenter render polls for minutes, not seconds — a face takes longer. */
const PRESENTER_POLL_MS = 240_000;
const PRESENTER_POLL_EVERY_MS = 8_000;

/**
 * Put a presenter on one scene, through the gateway that already exists.
 *
 * THE ORDER HERE IS THE WHOLE SAFETY PROPERTY, and it is not mine — it is the
 * order `/api/avatars` already uses and the reason `gateAvatar` is exported
 * separately from `renderAvatar` in the first place:
 *
 *   1. GATES. A restricted category, and a real person's face or voice without a
 *      consent record. These refuse BEFORE any money moves, because a refusal
 *      that cost an ACU is a charge for being told no.
 *   2. THE BUDGET. Reserved against the production's own authorisation, so a
 *      presenter cannot spend past what the customer agreed to. Nothing is
 *      charged by reserving — it is a promise about a budget.
 *   3. THE PROVIDER. Only now.
 *
 * Reversing 1 and 2 bills a refusal. Reversing 2 and 3 makes the platform pay
 * for a render the customer could not afford. Neither is acceptable, and a
 * second copy of these rules inside the studio would be a second place for them
 * to drift — which is why this calls the gateway's own gate rather than
 * re-checking consent itself.
 */
async function presenterScene(
  scene: VideoScene,
  project: VideoProject,
  dir: string,
): Promise<PremiumFootage> {
  const script = (scene.narration || "").trim();
  // The gateway's own judgement, quoted: a presenter with nothing to say renders
  // a person staring. A scene with no narration is not a presenter scene.
  if (!script) return { ok: false, note: "this scene has no script for a presenter to say, so it was rendered locally" };

  const presenter = project.presenter;
  if (!presenter) return { ok: false, note: "this production has no presenter chosen, so the scene was rendered locally" };

  const req = {
    brandId: project.brandId,
    script,
    avatarKind: presenter.kind,
    avatarId: presenter.avatarId,
    personName: presenter.personName,
    voiceId: presenter.voiceId,
    aspect: (project.aspect === "9:16" || project.aspect === "1:1" ? project.aspect : "16:9") as "9:16" | "16:9" | "1:1",
    nowISO: new Date().toISOString(),
  };

  // 1. GATES. Before the budget, before the provider.
  const gate = await gateAvatar(req);
  if (!gate.ok) {
    return { ok: false, note: `the presenter was refused — ${gate.error}${gate.hint ? ` ${gate.hint}` : ""}` };
  }

  // 2. THE BUDGET, against this production's authorisation. Billed per minute of
  //    script, at the gateway's own published price — not a second number.
  const minutes = billableMinutes(script);
  const cost = Math.max(0, Math.round(ACTION_COST_ACU.avatar * minutes));
  const held = await reserve(project.id, project.brandId, cost);
  if (!held.ok) {
    return {
      ok: false,
      waiting: true,
      note: `a presenter for this scene costs ${cost} ACU(s) for ${minutes} minute(s) of script and the production is not authorised for it — authorise more and continue, and nothing has been charged`,
    };
  }

  const release = async () => { await settle(project.id, project.brandId, cost, 0, 0); };

  // 3. THE PROVIDER.
  let job;
  try {
    job = await renderAvatar(req);
  } catch (e) {
    await release();
    return { ok: false, note: `the presenter render could not be started (${(e as Error).message}), so this scene was rendered locally` };
  }
  if (!job.ok) {
    await release();
    return { ok: false, note: `the presenter was refused — ${job.error}` };
  }
  // A brief is an honest deliverable on the gateway's own route and a non-answer
  // here: the studio needs a video file, not a shot list.
  if (job.mode === "brief" || !job.jobId) {
    await release();
    return { ok: false, note: "no avatar provider is configured, so this scene was rendered locally" };
  }

  const deadline = Date.now() + PRESENTER_POLL_MS;
  let current = await getAvatarRender(job.jobId);
  while (!("error" in current) && current.status === "rendering" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, PRESENTER_POLL_EVERY_MS));
    current = await getAvatarRender(job.jobId);
  }
  if ("error" in current) {
    await release();
    return { ok: false, note: `the presenter render was lost (${current.error}), so this scene was rendered locally` };
  }
  if (current.status === "rendering") {
    // THE RESERVATION STAYS. The provider is still working and will still be
    // billed, so releasing it here would let a continuation authorise the same
    // minutes twice over.
    return {
      ok: false,
      waiting: true,
      note: "the provider is still rendering this presenter — continue the production and it will pick up the same render, with nothing charged twice",
    };
  }
  if (current.status !== "ready" || !current.videoUrl) {
    await release();
    return { ok: false, note: `the presenter did not arrive — ${current.note || "the provider returned nothing"} — so this scene was rendered locally` };
  }

  // The same host guard as the music bed and the generated clip. A presenter
  // render is filed on our own storage, so a URL anywhere else is not ours.
  if (!musicHostAllowed(current.videoUrl)) {
    await release();
    return { ok: false, note: "the presenter video was hosted somewhere this platform does not fetch from, so this scene was rendered locally" };
  }

  try {
    const res = await fetch(current.videoUrl, { signal: AbortSignal.timeout(180_000) });
    if (!res.ok) {
      await release();
      return { ok: false, note: `the presenter video could not be downloaded (HTTP ${res.status}), so this scene was rendered locally` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < PREMIUM_MIN_BYTES) {
      await release();
      return { ok: false, note: `the presenter video was only ${buf.length} bytes, which is not a video, so this scene was rendered locally` };
    }
    if (buf.length > PREMIUM_MAX_BYTES) {
      await release();
      return { ok: false, note: "the presenter video was larger than this renderer accepts, so this scene was rendered locally" };
    }
    const path = join(dir, `presenter_${randomUUID()}.mp4`);
    await writeFile(path, buf);
    const pr = await probeFile(path);
    if (!pr || pr.durationSec <= 0) {
      await release();
      return { ok: false, note: "the presenter video could not be read back as video, so this scene was rendered locally" };
    }
    // The hold is converted to a spend by the caller, which settles it with the
    // rest of the scene's cost in one movement.
    return {
      ok: true,
      path,
      acu: cost,
      note: `${pr.durationSec.toFixed(1)}s of presenter video (${minutes} minute(s) of script)`,
    };
  } catch (e) {
    await release();
    return { ok: false, note: `the presenter video could not be fetched (${(e as Error).message}), so this scene was rendered locally` };
  }
}

/**
 * Get generated footage for one scene, through the gateway that already exists.
 *
 * THE EFFORT LAW, as `ai-effort.ts` states it rather than as it is often
 * paraphrased: there is no cap on how long the work runs, and an invocation is
 * not the work. `jobIdFor` in the gateway is DETERMINISTIC on (brandId, prompt),
 * so a scene whose render is still going when this invocation runs out finds THE
 * SAME JOB when the production is continued — it is not started again and it is
 * not charged again. That is why `waiting` hands off instead of falling back: a
 * local still would throw away footage the customer has already paid for.
 *
 * NOTHING IS CHARGED HERE. `startVideoRender` debits once, through `spendAcus`,
 * for the provider call it actually makes; this records what the gateway says it
 * charged so the production's ledger matches the wallet's. A second debit here is
 * exactly the double-billing the cost controller exists to prevent.
 */
async function premiumFootage(
  scene: VideoScene,
  project: VideoProject,
  dir: string,
  seconds: number,
): Promise<PremiumFootage> {
  const prompt = (scene.visualPrompt || scene.description || scene.objective || "").trim();
  if (!prompt) return { ok: false, note: "this scene has nothing to generate from, so it was rendered locally" };

  let job;
  try {
    job = await startVideoRender({
      brandId: project.brandId,
      prompt,
      seconds: Math.max(1, Math.round(seconds)),
      aspect: project.aspect,
      resolution: project.quality,
      // The studio's own spender, so staff renders are not billed to a customer
      // — the same rule the gateway already applies on its own route.
      spender: null,
    });
  } catch (e) {
    return { ok: false, note: `generated footage could not be started (${(e as Error).message}), so this scene was rendered locally` };
  }

  // A brief the reviewer refused, or no key at all. Both are honest terminal
  // states that cost nothing, and both mean this scene renders locally.
  if (job.status === "demo") return { ok: false, note: "generated footage is not configured, so this scene was rendered locally" };
  if (job.status === "failed") return { ok: false, note: `generated footage was not produced — ${job.note || "the provider returned nothing"} — so this scene was rendered locally` };

  const deadline = Date.now() + PREMIUM_POLL_MS;
  let current = job;
  while (current.status === "rendering" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, PREMIUM_POLL_EVERY_MS));
    const next = await getVideoRender(current.jobId);
    if ("error" in next) return { ok: false, note: `the render job was lost (${next.error}), so this scene was rendered locally` };
    current = next;
  }

  if (current.status === "rendering") {
    return {
      ok: false,
      waiting: true,
      note: "the provider is still generating this scene's footage — continue the production and it will pick up the same render, with nothing charged twice",
    };
  }
  if (current.status !== "ready" || !current.videoUrl) {
    return { ok: false, note: `generated footage did not arrive — ${current.note || "no clip was returned"} — so this scene was rendered locally` };
  }

  // THE SAME HOST GUARD THE MUSIC BED USES, and for the same reason: the gateway
  // hosts a finished clip on our own storage, so a URL that is anywhere else is
  // not a clip of ours and this fetch is not going to it.
  if (!musicHostAllowed(current.videoUrl)) {
    return { ok: false, note: "the generated clip was hosted somewhere this platform does not fetch from, so this scene was rendered locally" };
  }

  try {
    const res = await fetch(current.videoUrl, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) return { ok: false, note: `the generated clip could not be downloaded (HTTP ${res.status}), so this scene was rendered locally` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < PREMIUM_MIN_BYTES) return { ok: false, note: `the generated clip was only ${buf.length} bytes, which is not a video, so this scene was rendered locally` };
    if (buf.length > PREMIUM_MAX_BYTES) return { ok: false, note: "the generated clip was larger than this renderer accepts, so this scene was rendered locally" };
    const path = join(dir, `premium_${randomUUID()}.mp4`);
    await writeFile(path, buf);
    // IT HAS TO BE READABLE BY FFMPEG, not merely downloaded. A clip that probes
    // as nothing would fail inside the scene render with a filtergraph error
    // instead of here with a sentence.
    const pr = await probeFile(path);
    if (!pr || pr.durationSec <= 0) {
      return { ok: false, note: "the generated clip could not be read back as video, so this scene was rendered locally" };
    }
    return {
      ok: true,
      path,
      acu: Math.max(0, Math.round(Number(current.chargedAcu) || 0)),
      note: `${pr.durationSec.toFixed(1)}s of generated footage from ${current.provider}`,
    };
  } catch (e) {
    return { ok: false, note: `the generated clip could not be fetched (${(e as Error).message}), so this scene was rendered locally` };
  }
}

async function renderOneScene(
  scene: VideoScene,
  ctx: SceneRenderCtx,
  costAcu: number,
): Promise<
  | { ok: true; path: string; seconds: number; acu: number; premium?: string }
  | { ok: false; error: string; waiting?: true }
> {
  const { dir, frame, fps, palette, opts } = ctx;

  // 1. The picture. Deterministic from the scene id, so a re-render of this scene
  //    gives the same frame and the customer's approved cut does not shift.
  const seed = Array.from(scene.id).reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  let pngPath: string;
  // §227: whether this frame is OUR OWN artwork, which is what decides whether the
  // scene can be cut into depth planes at all. A supplied photograph has no
  // authored stack and we are not going to guess one from its pixels.
  let frameSource: "procedural" | "supplied" = "procedural";
  try {
    const supplied = scene.assetIds.find((a) => a.startsWith("/")) || undefined;
    const bg = supplied ? await readFile(supplied).catch(() => undefined) : undefined;
    const fr = await renderSceneFrame({ width: frame.width, height: frame.height, palette, seed, backgroundFrom: bg });
    frameSource = fr.source;
    pngPath = join(dir, `frame_${scene.id}.png`);
    await writeFile(pngPath, fr.png);
  } catch (e) {
    return { ok: false, error: `the scene image could not be built: ${(e as Error).message}` };
  }

  // 2. How long. MEASURED from the narration audio when there is any, estimated
  //    from the words only when there is not — never the other way round, because
  //    a guessed duration clips the last word off every scene.
  const audioPath = opts.narrationPaths?.[scene.id];
  let seconds = scene.targetSeconds;
  if (audioPath) {
    const ap = await probeFile(audioPath);
    if (ap && ap.durationSec > 0) seconds = sceneSecondsFromAudio(ap.durationSec);
    else return { ok: false, error: "the narration audio for this scene could not be read" };
  } else if (scene.narration) {
    seconds = estimateSceneSeconds(scene.narration);
  }

  // 2b. GENERATED FOOTAGE, when the router chose it and the customer authorised
  //     it. AFTER the duration is measured, because the provider is asked for a
  //     length and the narration is what decides that — asking first would
  //     generate a clip the scene then has to cut.
  // 2a. THE CUSTOMER'S OWN FOOTAGE, for a repurposed production. This scene's
  //     piece of it, taken from the one copy the production downloaded.
  let videoPath: string | undefined;
  let sourceStartSeconds: number | undefined;
  if (ctx.sourcePath && typeof scene.sourceStartSeconds === "number" && scene.sourceStartSeconds >= 0) {
    videoPath = ctx.sourcePath;
    sourceStartSeconds = scene.sourceStartSeconds;
  }
  let premiumNote: string | undefined;
  let premiumAcu = 0;
  // THIS PASS'S ROUTING DECISION, not the one stored on the scene. `methods` is
  // computed by `routeProduction` in `produce()` and written onto the scene only
  // AFTER it renders, so `scene.animationMethod` on the way in is the PREVIOUS
  // pass's answer — on the first pass, usually nothing at all. Reading it here
  // would have meant premium never fired on the pass that chose it, and then
  // fired on the next one after the router had already moved on.
  const routed: AnimationMethod | undefined = ctx.methods[scene.id] || scene.animationMethod;
  // A REPURPOSED SCENE IS NOT GENERATED. The customer already supplied the
  // picture; paying a provider to invent a different one would be spending money
  // to throw their footage away.
  // A PRESENTER COMES FIRST, because it is the scene rather than a backdrop for
  // it: when the customer asked for a person saying these words, generating
  // footage of something else instead is not a cheaper version of that, it is a
  // different scene. The same reason a repurposed shot is never generated over.
  if (!videoPath && routed === "TALKING_CHARACTER") {
    const got = await presenterScene(scene, ctx.project, dir);
    if (got.ok) {
      videoPath = got.path;
      premiumAcu = got.acu;
      premiumNote = got.note;
    } else if (got.waiting) {
      // NOT a local fallback. Either the provider is still rendering and will
      // still bill, or the budget needs raising — in both cases the honest move
      // is to hand off, not to quietly deliver a still of nobody.
      return { ok: false, error: got.note, waiting: true };
    } else {
      premiumNote = got.note;
    }
  }

  if (!videoPath && routed && isPremiumMethod(routed) && ctx.project.premiumAuthorised) {
    const got = await premiumFootage(scene, ctx.project, dir, seconds);
    if (got.ok) {
      videoPath = got.path;
      premiumAcu = got.acu;
      premiumNote = got.note;
    } else if (got.waiting) {
      // NOT a local fallback. The money is already spent and the clip is coming.
      return { ok: false, error: got.note, waiting: true };
    } else {
      premiumNote = got.note;
    }
  }

  // 3. The move. Only a move this build actually performs.
  //    A generated clip has its own motion, so a camera move on top of it is two
  //    moves fighting; the clip is held and its own motion is the shot.
  const move: CameraMove = videoPath
    ? "hold"
    : isCameraMove(scene.cameraMove) ? scene.cameraMove : "ken_burns";
  // The duration of a repurposed scene is the SHOT's, not the narration's: the
  // whole point is to keep the customer's own cut. A scene that stretched to fit
  // a voiceover would re-time footage they already approved.
  if (videoPath && ctx.sourcePath && typeof scene.sourceStartSeconds === "number" && !audioPath) {
    seconds = Math.max(0.3, scene.targetSeconds);
  }

  const outPath = join(dir, `seg_${String(scene.order).padStart(4, "0")}_${scene.id}.mp4`);

  // ---------------------------------------------------------------- TIER 5
  // PARALLAX, and the one condition it cannot do without. The planes are cut from
  // the artwork THIS PLATFORM COMPOSED, so a supplied photograph routes straight
  // past: we know the depth of what we drew and we would only be guessing at the
  // depth of a photograph. A generative model guesses; we decline instead, which
  // is the difference between tier 5 and a worse tier 6.
  //
  // It needs no provider and no key — it is our own CPU — which is what finally
  // makes `cinematic` quality mean something.
  if (!videoPath && routed === "LOCAL_GENERATIVE" && frameSource === "procedural" && seconds >= 1) {
    try {
      const planes = await renderScenePlanes({ width: frame.width, height: frame.height, palette, seed });
      const paths: { path: string; depth: "far" | "mid" | "near" | "lens"; rate: number }[] = [];
      for (const pl of planes) {
        const f = join(dir, `plane_${scene.id}_${pl.depth}.png`);
        await writeFile(f, pl.png);
        paths.push({ path: f, depth: pl.depth, rate: pl.rate });
      }
      // The drift follows the scene's own camera move, so a storyboard that said
      // "pan left" still pans left — it simply gains depth while doing it.
      const drift = move === "pan_right" ? "right"
        : move === "dolly_in" || move === "zoom_in" ? "in"
        : move === "dolly_out" || move === "zoom_out" ? "out"
        : "left";
      const built = parallaxArgs({
        planes: paths, audioPath, seconds, width: frame.width, height: frame.height, fps,
        drift, outputPath: outPath,
      });
      const pr = await renderTo(built.args, outPath);
      if (pr.ok && Math.abs(pr.probe.durationSec - seconds) <= 0.5) {
        return { ok: true, path: outPath, seconds, acu: costAcu };
      }
      // A parallax render that came out wrong falls through to the flat one
      // rather than failing the scene: the customer gets their video.
    } catch {
      // Same: the still render below is the fallback, exactly as it is for a
      // premium clip that could not be fetched.
    }
  }

  const { args } = sceneArgs({
    imagePath: pngPath,
    // The clip when there is one, and the still is still there as the fallback
    // the composition type documents.
    videoPath,
    // WHERE IN IT. Without this line every scene of a repurposed video would be
    // the same opening shot — the file would be fetched, the trim points stored,
    // the composer able to seek, and the offset never handed over.
    sourceStartSeconds,
    audioPath,
    outputPath: outPath,
    width: frame.width,
    height: frame.height,
    fps,
    seconds,
    move,
    // THE SCENE'S OWN CURVE, when it has one. Without this line the keyframes
    // would be validated at the door, normalised in the store, compiled by the
    // renderer — and never arrive, which is the defect this codebase produces
    // more than any other: a value that exists on one side of a boundary and
    // never crosses it.
    keyframes: scene.keyframes,
    fit: "cover",
  });

  const r = await renderTo(args, outPath);
  if (!r.ok) return { ok: false, error: `${r.error}${r.stderr ? ` — ${r.stderr.split("\n").slice(-2).join(" ")}` : ""}` };

  // The render is only finished if the file says what we asked for.
  if (Math.abs(r.probe.durationSec - seconds) > 0.5) {
    return { ok: false, error: `the rendered scene is ${r.probe.durationSec.toFixed(2)}s but should be ${seconds.toFixed(2)}s` };
  }
  // The gateway's charge REPLACES the local estimate for this scene. Adding them
  // would bill a customer for a local render that never happened.
  return {
    ok: true, path: outPath, seconds,
    acu: videoPath ? premiumAcu : costAcu,
    premium: premiumNote,
  };
}

async function assembleFinished(
  project: VideoProject,
  dir: string,
  opts: ProduceOptions,
  // Passed in rather than read again: the identity is resolved once per
  // production, in `runStages`, and a second read could disagree with the one
  // the frames were actually painted with.
  brandPalette: PaletteChoice | null = null,
): Promise<DirectorOutcome> {
  const scenes = (await listScenes(project.id, project.brandId)).filter((s) => s.segmentUrl);
  if (!scenes.length) return { status: "failed", reason: "no_segments", message: "No rendered scenes to assemble." };

  // Read off the scenes rather than carried through the loop: the pass that
  // generated a clip is often not the pass that assembles the video.
  const premiumNotes = scenes.map((sc) => sc.premiumNote).filter((n): n is string => Boolean(n));

  const asmErr = await setStage(project, "ASSEMBLING");
  if (asmErr) return { status: "blocked", reason: "bad_state", message: asmErr };
  const frame = projectFrame(project);
  const segments = scenes.map((s) => s.segmentUrl as string);

  // Probe every segment before joining. §19's corruption check, and the thing
  // that decides whether the fast path is even legal.
  const probes: ProbeResult[] = [];
  for (const p of segments) {
    const pr = await probeFile(p);
    if (!pr) return { status: "failed", reason: "unreadable_segment", message: `A rendered scene could not be read back: ${p}` };
    probes.push(pr);
  }

  // ---- the joins the scenes asked for. Stored on every scene since Phase 1 and
  // rendered on none of them until now: a hard cut was emitted whatever the
  // field said. Clamped by `transitionPlan` against the MEASURED durations, so
  // an overlap can never eat the shots it joins.
  const segmentSeconds = probes.map((pr) => pr.durationSec);
  const plan = transitionPlan(scenes.map((sc) => sc.transition), segmentSeconds);
  const transitioned = hasRealTransition(plan);

  const match = segmentsMatch(probes);
  // A transition CANNOT be stream-copied — overlapping two shots is re-encoding
  // by definition, so asking for one takes the fast path off the table.
  // NOTE: burnt-in captions also force the filter path, and the SRT is built
  // below — so this is recomputed there rather than read as final here.
  let needsFilter = Boolean(opts.musicPath || opts.subtitlePath) || !match.ok || transitioned;
  const outPath = join(dir, `final_${randomUUID()}.mp4`);

  // ---- captions, burnt in. The option existed since Phase 2 and NOTHING EVER
  // SET IT: `assembleArgs` took a `subtitlePath`, `produce()` accepted one, and
  // no door in the product supplied one, so every finished video was silent in a
  // muted feed. The cues are laid out on the timeline the assembler will really
  // produce — overlaps subtracted — because a transition shortens the video and
  // cues placed on the un-overlapped timeline drift further behind the voice
  // with every join.
  // ---- the music bed, in the same state captions were in until §216: the
  // ducking chain has existed since Phase 2, `produce()` has taken a
  // `musicPath`, and nothing in the product ever set one.
  let musicPath = opts.musicPath;
  let musicNote = "";
  if (!musicPath && project.musicUrl) {
    if (!musicHostAllowed(project.musicUrl)) {
      // Not a failure of the production — the video is fine without music. But
      // it must be SAID, or a customer who uploaded a track gets a silent bed
      // and no reason why.
      musicNote = musicRefusal(project.musicUrl);
    } else {
      const got = await fetchMusic(project.musicUrl, dir);
      if (got.ok) musicPath = got.path;
      else musicNote = got.why;
    }
  }

  let subtitlePath = opts.subtitlePath;
  let cueCount = 0;
  if (!subtitlePath && project.captions !== false) {
    const cues = cuesForScenes(
      scenes.map((sc) => sc.narration || ""),
      scenes.map((sc) => sc.actualSeconds ?? sc.targetSeconds),
      transitioned ? plan : undefined,
    );
    if (cues.length) {
      const srt = join(dir, `captions_${randomUUID()}.srt`);
      await writeFile(srt, srtForCues(cues), "utf8");
      subtitlePath = srt;
      cueCount = cues.length;
    }
  }

  // Burning text into the picture is a re-encode by definition, so a captioned
  // production can never take the stream-copy fast path.
  // Mixing a bed under the voice is a re-encode by definition, as is burning
  // text into the picture, so neither can take the stream-copy fast path.
  if (subtitlePath || musicPath) needsFilter = true;

  let outcome;
  if (!needsFilter) {
    // The fast path — twenty times quicker, and legal ONLY because every segment
    // was just proved identical. There is no "trust me" option.
    // The stream-copy path re-encodes nothing, so it can burn nothing in. It is
    // only reachable when there is no SRT (burning forces the filter path
    // above), and setting this to zero keeps the report true if that ever
    // changes.
    cueCount = 0;
    const listPath = join(dir, "concat.txt");
    await writeFile(listPath, concatListFile(segments));
    outcome = await renderTo(concatCopyArgs(listPath, outPath), outPath);
  } else {
    // Built as ONE object so that what is REPORTED is read back out of what was
    // actually handed to ffmpeg. A driver mutation that severed the SRT from
    // this call still produced "2 caption(s) burnt in" on a video with none,
    // because the count was set where the file was written rather than where it
    // was used. A message a customer reads must not be able to say that.
    const assembly = {
      segmentPaths: segments,
      outputPath: outPath,
      width: frame.width,
      height: frame.height,
      fps: project.fps,
      music: musicPath ? { path: musicPath, volume: opts.musicVolume ?? 0.18, duck: true } : undefined,
      subtitlePath,
      transitions: plan,
      segmentSeconds,
    };
    if (!assembly.subtitlePath) cueCount = 0;
    const { args } = assembleArgs(assembly);
    outcome = await renderTo(args, outPath);
  }

  if (!outcome.ok) {
    await patchProject(project.id, project.brandId, { state: "FAILED", error: outcome.error });
    return { status: "failed", reason: "assembly", message: `The scenes did not assemble: ${outcome.error}` };
  }

  // ---- the quality gate. §19, and the only thing that decides COMPLETED.
  const qcErr = await setStage(project, "QUALITY_CHECK");
  if (qcErr) return { status: "blocked", reason: "bad_state", message: qcErr };
  // THE SAME FUNCTION THE RENDERER USED. A transition removes its own length
  // from the running time, once per join; working that out separately here is
  // how a correct video gets failed by its own quality gate for being exactly
  // as short as it was asked to be.
  const expected = assembledSeconds(
    scenes.map((s) => s.actualSeconds ?? s.targetSeconds),
    transitioned ? plan : undefined,
  );
  const loud = await measureLoudness(outPath);
  const black = await measureBlack(outPath);
  const qc = runQc({
    probe: outcome.probe,
    expect: {
      durationSec: expected,
      width: frame.width,
      height: frame.height,
      fps: project.fps,
      segments: segments.length,
      expectAudio: true,
    },
    // Handed over as measured. A null stays null — it is never replaced with a
    // number, because a substituted zero reads downstream as a real reading.
    loudness: loud,
    blackSeconds: black,
  });

  if (!qc.pass) {
    await patchProject(project.id, project.brandId, { state: "FAILED", error: qc.summary });
    return { status: "failed", reason: "quality_check", message: `The finished file did not pass its checks: ${qc.summary}` };
  }

  await patchProject(project.id, project.brandId, {
    state: "COMPLETED",
    exportUrls: [outPath],
    error: undefined,
  });
  return {
    status: "completed",
    outputPath: outPath,
    qc,
    seconds: outcome.probe.durationSec,
    captions: cueCount || undefined,
    music: musicPath ? true : undefined,
    palette: brandPalette
      ? { ...brandPalette.palette, source: brandPalette.source, skipped: brandPalette.skipped }
      : undefined,
    // A refused or unreachable track is SAID, not swallowed. A customer who
    // uploaded music and got a silent bed with no explanation has no way to tell
    // a rejected host from a broken file.
    musicNote: musicNote || undefined,
    // WHAT GENERATED FOOTAGE DID, per scene, whether it worked or fell back. A
    // paid feature that quietly did not happen is the complaint this answers.
    premiumNotes: premiumNotes.length ? premiumNotes : undefined,
    message:
      `Finished: ${scenes.length} scene(s), ${outcome.probe.durationSec.toFixed(2)}s at ${frame.width}×${frame.height}` +
      (cueCount ? `, ${cueCount} caption(s) burnt in` : "") +
      (musicPath ? ", music bed mixed under the voice" : "") +
      `. ${qc.summary}` +
      (brandPalette ? ` ${paletteNote(brandPalette)}` : "") +
      (musicNote ? ` ${musicNote}` : "") +
      (premiumNotes.length ? ` Generated footage: ${premiumNotes.join("; ")}.` : ""),
  };
}

/**
 * Build a timeline from the stored scenes, so the editor has something to open.
 *
 * One visual clip and one narration clip per scene, on cuts. Transitions and
 * keyframes are Phase 3; a timeline that claimed them would be a timeline the
 * renderer cannot honour.
 */
export function timelineFromScenes(project: VideoProject, scenes: VideoScene[]): Timeline {
  const frame = projectFrame(project);
  const fps = project.fps;
  let cursor = 0;
  const visual: Timeline["tracks"][number]["clips"] = [];
  const narration: Timeline["tracks"][number]["clips"] = [];

  for (const s of scenes) {
    const dur = framesFor(s.actualSeconds ?? s.targetSeconds, fps);
    visual.push({
      id: `v_${s.id}`, sceneId: s.id,
      startFrame: cursor, durationFrames: dur,
      assetId: s.assetIds[0],
      animationMethod: (s.animationMethod || "STILL") as NonNullable<VideoScene["animationMethod"]>,
      reused: s.reused === true,
    });
    if (s.narration) {
      narration.push({ id: `n_${s.id}`, sceneId: s.id, startFrame: cursor, durationFrames: dur, text: s.narration, volume: 1 });
    }
    cursor += dur;
  }

  return {
    schemaVersion: 1,
    projectId: project.id,
    revision: project.revision,
    width: frame.width,
    height: frame.height,
    fps,
    durationFrames: Math.max(1, cursor),
    tracks: [
      { id: "track_visual", type: "visual", order: 0, clips: visual },
      { id: "track_narration", type: "narration", order: 1, clips: narration },
    ],
  };
}
