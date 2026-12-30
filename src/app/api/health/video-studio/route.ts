import { NextResponse } from "next/server";

import { requireAuth, cronAuthorised, rateLimit, clientKey } from "@/backend/guard";

import { renderCapability, probeFilters } from "@/backend/video-render-local";
import { voiceConfigured, voiceBase, textToSpeech, MAX_TTS_CHARS } from "@/backend/voice";
import { ffmpegCloudConfigured } from "@/backend/ffmpeg-cloud";
import { workerActivity } from "@/backend/video-jobs";
import { BUILDABLE_MODES, PRODUCTION_MODES } from "@/backend/video-projects";
import { EXECUTABLE_METHODS, methodReachability } from "@/backend/video-director";
import { priceCatalogue } from "@/backend/video-budget";

// WILL THE VIDEO STUDIO WORK ON THIS DEPLOYMENT? Asked of the deployment itself.
//
// WHY THIS EXISTS. The studio was proved end to end on a container that has
// ffmpeg and no provider keys. The live platform is the exact inverse: it has
// the keys and no ffmpeg. So neither environment on its own can answer "will it
// work when we test it for real", and the honest answer is not something to
// reason out from two half-answers — it is something to ASK THE DEPLOYMENT.
//
// Everything here is read PER REQUEST, never captured at import, for the reason
// the SMTP probe records: a diagnostic that disagrees with the system it
// describes is worse than none, because it sends the reader to fix something
// that is not broken.
//
// Two things this endpoint will never do:
//
//   • Return a key, a prefix of one, or its length. It reports only whether one
//     is present and what the provider did when it was used.
//   • Spend money without being asked, OR let a stranger spend it. The verdict
//     below is readable by anyone, like every sibling health route, because it
//     is configuration state and no value. The LIVE PROVIDER CALL is different
//     in kind: it is the only thing in `src/app/api/health` that costs money, so
//     it needs ?probe=voice AND a platform-admin session or the scheduler
//     bearer, and it is rate-limited besides. An endpoint anybody could refresh
//     to bill the owner is not a health check, it is a tap left running.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** The shortest thing worth saying, so a live probe costs one unit and no more. */
const PROBE_LINE = "MarketWar narration check.";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const wantsVoiceProbe = url.searchParams.get("probe") === "voice";

  const render = await renderCapability();
  // Not just "is there an ffmpeg" but "can THIS ffmpeg do the work". A minimal
  // build reports its version perfectly well and has no libass, so burnt-in
  // captions fail at the filtergraph AFTER the scenes are rendered and charged
  // for — healthy-looking all the way to a bill for nothing.
  const filters = render.ffmpeg
    ? await probeFilters()
    : { ok: false, missing: [] as string[], checked: 0, why: "There is no local ffmpeg to ask." };
  const worker = await workerActivity();
  const hosted = ffmpegCloudConfigured();
  const voiceKey = voiceConfigured();

  // WHERE SPEECH REQUESTS ACTUALLY GO. If someone has pointed this at a
  // stand-in and forgotten, every "narration works" result below would be true
  // of the stand-in and false of the product. Reported as a plain boolean plus
  // the host, never the full URL, which could carry a path someone treated as
  // a secret.
  const base = voiceBase();
  const voiceHost = (() => { try { return new URL(base).host; } catch { return "unparseable"; } })();
  const voiceIsLiveProvider = voiceHost === "api.elevenlabs.io";

  const reachability = methodReachability();
  const blockers: string[] = [];
  const working: string[] = [];

  // ---- what works here regardless of anything else
  working.push("Creating productions, writing storyboards, routing every scene to a method, pricing the whole thing and authorising a budget. None of this needs a key and none of it spends anything.");

  // ---- rendering
  if (render.canRender && filters.checked > 0 && !filters.ok) {
    // ffmpeg IS here and cannot do the job. The one state that would otherwise
    // read as perfectly healthy right up to a charged, failed render.
    blockers.push(
      `There is an ffmpeg here (${render.version}) but it is missing ${filters.missing.length} filter(s) the studio needs: ` +
      `${filters.missing.join(", ")}. A production would render its scenes, charge for them, and then fail at the assembly. ` +
      `Install Debian's ffmpeg package, which has all of them — infra/render-node/Dockerfile does exactly that.`,
    );
  } else if (render.canRender) {
    working.push(`Rendering, locally: ${render.version} — all ${filters.checked} filters the studio uses are present.`);
  } else if (worker.configured && worker.lastCompletedAt) {
    // CLEARED BY WORK DONE, NEVER BY CONFIGURATION PRESENT. The secret being
    // set proves somebody typed it; a COMPLETED job proves a container claimed
    // work, ran ffmpeg, uploaded a file and reported back. This endpoint exists
    // because those two were being confused, so it must not confuse them here.
    working.push(`Rendering, on a worker: one has completed a job (last at ${worker.lastCompletedAt}). Productions are queued here and finished there.`);
  } else if (worker.configured) {
    blockers.push(
      worker.lastClaimAt
        ? `A render worker is configured and has claimed work (last at ${worker.lastClaimAt}) but has never COMPLETED a job, so nothing proves it can finish one. Check the worker's logs.`
        : "A render worker is configured but has never claimed a job, so nothing is draining the queue. Check that the container is running and that VIDEO_WORKER_SECRET matches on both sides.",
    );
  } else {
    // THE HOSTED PIPELINE CANNOT STAND IN FOR THIS, and saying otherwise would
    // send the owner looking for a key that cannot help. Every camera move the
    // studio makes is an ffmpeg filter_complex (zoompan, scale, overlay,
    // concat), and `hostedApiUnsupportedReason` records that the hosted service
    // does not support filter_complex at all. So this is not "a Phase 3 wiring
    // job" — the capability is absent at the other end.
    blockers.push(
      hosted
        ? "There is no ffmpeg on this node. FFMPEG_CLOUD_API_KEY is set, but it does NOT help here: the hosted service cannot run filter_complex, and every camera move the studio makes is one. A studio production cannot be finished on a serverless deployment with or without that key."
        : "There is no ffmpeg on this node, so nothing can be rendered here. Note that FFMPEG_CLOUD_API_KEY would not change this — the hosted service cannot run filter_complex, which every camera move needs.",
    );
    blockers.push("To finish productions, run the platform where ffmpeg is installed — a container host (Cloud Run, Fly, a VPS) rather than a serverless function. Everything before the render works here and is saved, so a storyboard written and priced on this deployment is finished by a node that has ffmpeg.");
  }

  // ---- narration
  if (!voiceKey) {
    blockers.push("ELEVENLABS_API_KEY is not set, so scenes would be rendered silent and their length estimated from the word count rather than measured from the audio.");
  } else if (!voiceIsLiveProvider) {
    blockers.push(`ELEVENLABS_BASE_URL points speech at ${voiceHost}, not the live provider. Narration would be synthesised by whatever is at that address.`);
  } else {
    working.push("Narration: a voice key is present and speech requests go to the live provider.");
  }

  let voiceProbe: Record<string, unknown> | null = null;
  if (wantsVoiceProbe) {
    const rl = rateLimit(clientKey(req, "health-video-studio"), 6, 60_000, Date.now());
    // `ok` IS NOT ENOUGH, AND I MADE THIS EXACT MISTAKE HERE.
    //
    // `requireAuth` returns `{ ok: true, enforced: false }` when Firebase Admin
    // is unconfigured — the documented behaviour that keeps the zero-config
    // demo working. So the first version of this gate was no gate at all on any
    // deployment without Firebase Admin: driving it signed out, an anonymous
    // caller made a real provider call and spent real money. `/api/health/email`
    // carries a long comment about being found open for precisely this reason,
    // which is how this was caught rather than shipped.
    //
    // The paid branch therefore demands ENFORCED identity. The scheduler bearer
    // is the escape hatch that matters: `cronAuthorised` works without Firebase
    // Admin, so an operator on such a deployment can still run the probe with
    // CRON_SECRET instead of being locked out of their own diagnostic.
    const session = await requireAuth(req, { scope: "platform_admin" });
    //
    // AND `.ok`, NOT THE OBJECT. `cronAuthorised` returns `{ ok, reason }`, and
    // an object is always truthy — so `cronAuthorised(req) || …` is `if (true)`
    // and the whole gate evaporates. The first fix here had exactly that bug and
    // an anonymous caller went on spending; it was caught by driving the built
    // server signed out and counting the provider's requests, not by reading.
    const admin = { ok: cronAuthorised(req).ok || (session.ok && session.enforced === true) };
    if (!rl.ok) {
      voiceProbe = { ok: false, ran: false, error: "Too many probes. This one spends money, so it is rate-limited." };
    } else if (!admin.ok) {
      voiceProbe = { ok: false, ran: false, error: "The live probe spends one billing unit of speech, so it needs an ENFORCED platform-admin session or the scheduler bearer (CRON_SECRET). On a deployment without Firebase Admin there is no way to tell an admin from a stranger, so it refuses rather than spends. The verdict above needed neither." };
    } else {
      voiceProbe = await probeVoice(voiceKey);
    }
    if (voiceProbe.ok !== true && voiceProbe.ran === true) {
      blockers.push(`A real speech request was made and did not produce audio: ${String(voiceProbe.error || "no reason given")}`);
    }
  }

  const ready = blockers.length === 0;

  return NextResponse.json({
    ready,
    verdict: ready
      ? "A production can be taken all the way to a finished file on this deployment."
      : "A production cannot be finished on this deployment. What is missing is listed in `blockers`, in the order it would stop you.",
    render: {
      localFfmpeg: render.canRender,
      via: render.via,
      version: render.version || null,
      // Reported as numbers, not a boolean, so "0 of 0 checked" can never read
      // as "all present" — which is what it would mean on a node with no ffmpeg.
      filtersChecked: filters.checked,
      filtersOk: filters.ok,
      filtersMissing: filters.missing,
      hostedPipelineConfigured: hosted,
      why: render.why,
    },
    worker: {
      ...worker,
      // THE DISTINCTION THIS ENDPOINT IS FOR, stated in the payload so nobody
      // has to infer it: a secret proves somebody typed it, a claim proves a
      // container is alive, and only a COMPLETED job proves it can finish one.
      provenByCompletedWork: Boolean(worker.configured && worker.lastCompletedAt),
      note: worker.configured
        ? "Productions are queued here and rendered on the worker. `oldestQueuedAt` creeping upwards means nothing is draining the queue."
        : "VIDEO_WORKER_SECRET is not set, so no worker can claim anything. See infra/render-node/README.md.",
    },
    narration: {
      keyPresent: voiceKey,
      pointsAtLiveProvider: voiceIsLiveProvider,
      host: voiceHost,
      maxCharactersPerRequest: MAX_TTS_CHARS,
      acuPer1000Chars: priceCatalogue().acu.voicePer1000Chars,
      note: "A script longer than the per-request limit is split at sentence boundaries and rejoined, never truncated. The same sentence in the same voice is never bought twice.",
      liveProbe: voiceProbe,
    },
    scope: {
      buildableModes: BUILDABLE_MODES.length,
      totalModes: PRODUCTION_MODES.length,
      executableMethods: EXECUTABLE_METHODS,
      // §229: EXECUTABLE and REACHABLE are different questions, and until now
      // only the first was published. A method is executable when this build has
      // a renderer for it, and reachable when a production can actually ROUTE to
      // it — which needs something to supply the assets the router scores it on.
      // `check:producers` found four asset fields with no producer anywhere, so
      // REUSED_ANIMATION was advertised here as executable while no scene the
      // customer can describe could ever select it. Derived from the real scorer,
      // never listed, so giving one of those fields a producer changes this
      // answer by itself.
      reachableMethods: reachability.reachable,
      unreachableMethods: reachability.unreachable,
      note: "Modes that cannot yet be built are refused when a production is created, with the phase they are planned for — they are never created as productions that then go nowhere. `executableMethods` is what this build can render; `reachableMethods` is what a production can actually route to, and a method in the first list but not the second is one whose required assets nothing supplies.",
    },
    working,
    blockers,
    howToRead:
      "ready=true means a brief can become an MP4 here. ready=false does NOT mean the studio is broken — read `working` for what still functions, which on a serverless deployment is everything except the render itself. " +
      "Add ?probe=voice to make ONE real speech request and confirm the provider answers this deployment; it costs one billing unit of speech and is the only thing here that spends anything.",
  });
}

/**
 * Make one real request and report what came back.
 *
 * This is the whole point of the endpoint: `keyPresent: true` says a string is
 * set in the environment, which is a different claim from "the provider accepts
 * it". A key that is revoked, out of credit, or for the wrong account looks
 * identical to a working one until something asks it to speak.
 */
async function probeVoice(keyPresent: boolean): Promise<Record<string, unknown>> {
  if (!keyPresent) {
    return { ok: false, ran: false, error: "No voice key is set, so there was nothing to probe." };
  }
  const started = Date.now();
  try {
    const r = await textToSpeech({ text: PROBE_LINE });
    const ms = Date.now() - started;
    if (!r.ok || !r.audio) {
      return { ok: false, ran: true, ms, error: r.error || "The provider returned no audio." };
    }
    return {
      ok: true,
      ran: true,
      ms,
      // EVIDENCE, not a claim. Bytes that arrived and the type they arrived as.
      bytes: r.audio.byteLength,
      contentType: r.contentType,
      charactersBilled: r.chars,
      note: "Real audio was returned by the live provider to this deployment. The bytes were measured and discarded — nothing was stored.",
    };
  } catch (e) {
    return { ok: false, ran: true, ms: Date.now() - started, error: e instanceof Error ? e.message : "The speech request threw." };
  }
}
