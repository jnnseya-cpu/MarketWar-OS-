// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// RUNNING FFMPEG, SAFELY — the execution side of the Video Studio.
//
// `video-compose.ts` BUILDS argument arrays and runs nothing. This module runs
// them and builds nothing. The split is deliberate: the half that composes a
// filtergraph is pure and therefore testable without a binary, and the half that
// spawns a process is small enough to audit in one sitting.
//
// WHY THIS EXISTS WHEN `ffmpeg-cloud.ts` AND `worker/` ALREADY DO RENDERING.
// Not a second render path — a different SHAPE of job. The existing queue carries
// a `RenderPass`: one source video, one optional asset, `$IN` → `$OUT`. A studio
// scene has no source video at all; it is composed from an image AND an audio
// file AND a duration, and an assembly takes N segments at once. The pass model
// cannot express two inputs, so rather than quietly bend it — and change the
// deployed worker's contract — the studio runs its own argv through the binary
// directly. Extending `RenderPass` to multiple inputs so studio work can ride
// the existing queue is Phase 3, and is recorded as such in the plan.
//
// WHERE IT ACTUALLY RUNS. Wherever an ffmpeg binary exists: this container, the
// `worker/` container (which already has one), and any self-hosted node. It does
// NOT run on Vercel, which has no ffmpeg and a 60-second ceiling — and
// `renderCapability()` says so honestly rather than failing at the first spawn.
// A production on a deployment with no renderer stops with a message naming what
// is missing. It does not pretend.
//
// THE SECURITY RULES, which are the whole reason this file is as boring as it is:
//   • `execFile`, never `exec`, and never a shell. Every value is an element of
//     an argument array, so a filename containing `; rm -rf /` is a filename.
//   • No value is interpolated into a filter string by this module — the
//     composer does that, and escapes what it must (`escapeFilterPath`).
//   • Every spawn carries a timeout. The effort law is explicit that a provider
//     timeout is what MAKES effort possible: a render that hangs forever eats the
//     whole invocation and the customer gets nothing.
//   • stderr is captured and returned, never logged wholesale — a path can carry
//     a customer's own words.

import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { parseProbe, probeArgs, loudnessArgs, parseLoudness, type ProbeResult } from "@/backend/video-compose";
import { blackDetectArgs, parseBlackSeconds } from "@/backend/video-qc";

/** How long one ffmpeg invocation may run. Generous, but not unbounded. */
export const RENDER_TIMEOUT_MS = Number(process.env.VIDEO_RENDER_TIMEOUT_MS || 600_000);
/** ffmpeg writes a lot on error; this is enough to diagnose and not enough to flood. */
const MAX_STDERR_BYTES = 256 * 1024;

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";

export type RunResult = {
  ok: boolean;
  code: number | null;
  stdout: string;
  /** Captured, not logged. The caller decides what is safe to surface. */
  stderr: string;
  ms: number;
  timedOut: boolean;
};

function run(bin: string, args: string[], timeoutMs = RENDER_TIMEOUT_MS): Promise<RunResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      bin, args,
      { timeout: timeoutMs, maxBuffer: MAX_STDERR_BYTES, windowsHide: true, encoding: "utf8" },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string }) | null;
        // `code` is the exit status for a process that ran, and a string like
        // "ENOENT" when the binary is missing — two very different failures that
        // must not be reported the same way.
        const numericCode = typeof e?.code === "number" ? e.code : err ? null : 0;
        resolve({
          ok: !err,
          code: numericCode,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          ms: Date.now() - started,
          timedOut: Boolean(e?.killed) && e?.signal === "SIGTERM",
        });
      },
    );
  });
}

// --------------------------------------------------------------- capability
let filterCache: { ok: boolean; missing: string[]; checked: number; why: string } | null = null;
let cached: { ffmpeg: boolean; ffprobe: boolean; version: string } | null = null;

/**
 * Can this deployment render at all, and what with?
 *
 * Asked ONCE and cached, because the answer cannot change inside a process, and
 * because a capability probe that runs per scene is 40 extra spawns on a
 * 40-scene production.
 */
/**
 * Every FFmpeg filter this studio actually emits.
 *
 * WHY THIS LIST EXISTS. `infra/render-node/Dockerfile` asserts that "Debian's
 * build has libx264, libvpx and the filter set the studio's camera moves need"
 * — and nothing checked it. The container that renders is built on
 * `node:22-bookworm-slim` and gets Debian's FFmpeg 5.1.x, while this repository
 * is developed against whatever the development box has (6.1.1 on Ubuntu here).
 * A filter present in one and absent in the other is a production that renders
 * four scenes, charges for them, and dies at a filtergraph — the §211 shape
 * exactly: works everywhere except where it ships.
 *
 * A MINIMAL BUILD IS THE REAL RISK, more than the version. `subtitles` needs
 * libass, and an FFmpeg compiled without it still reports a version happily and
 * fails the moment captions are burnt in.
 *
 * Kept honest by a test that scans the modules which build filtergraphs and
 * fails if any filter they emit is missing from this list.
 */
export const REQUIRED_FILTERS = [
  // geometry and normalisation, on every single segment
  "scale", "pad", "setsar", "fps", "format",
  // the camera move
  "zoompan", "crop",
  // holding the last frame of premium footage that is shorter than its scene
  "tpad",
  // joining: a hard cut, and the transitions of §214
  "concat", "xfade", "null",
  // audio: normalisation, the music bed, ducking, the limiter
  "aformat", "aloop", "volume", "asplit", "sidechaincompress", "amix", "alimiter",
  "acrossfade", "anull",
  // burnt-in captions (libass) and the quality gate's black-frame detector
  "subtitles", "blackdetect",
] as const;

/**
 * Which of the filters we need this FFmpeg actually has.
 *
 * Cached with the version probe: `ffmpeg -filters` is a process spawn, and a
 * capability probe that runs per scene is 40 extra spawns on a 40-scene
 * production.
 */
export async function probeFilters(): Promise<{ ok: boolean; missing: string[]; checked: number; why: string }> {
  if (!filterCache) {
    const r = await run(FFMPEG, ["-hide_banner", "-filters"], 20_000);
    if (!r.ok) {
      filterCache = { ok: false, missing: [], checked: 0, why: "FFmpeg would not list its filters, so nothing can be said about them." };
    } else {
      // Each line is " TSC name  in->out  description"; the name is the second
      // field. Matching the whole line would find a filter's name inside another
      // filter's DESCRIPTION, which reads as present when it is not.
      const have = new Set<string>();
      for (const line of r.stdout.split("\n")) {
        const m = /^\s*[A-Z.]{1,4}\s+(\S+)\s/.exec(line);
        if (m) have.add(m[1]);
      }
      const missing = REQUIRED_FILTERS.filter((f) => !have.has(f));
      filterCache = {
        ok: missing.length === 0,
        missing,
        checked: REQUIRED_FILTERS.length,
        why: missing.length === 0
          ? `All ${REQUIRED_FILTERS.length} filters the studio uses are present.`
          : `This FFmpeg is missing ${missing.length} filter(s) the studio needs: ${missing.join(", ")}. ` +
            `A build without libass has no "subtitles" and cannot burn in captions; one without the filter set cannot do camera moves or transitions.`,
      };
    }
  }
  return filterCache;
}

export async function renderCapability(): Promise<{
  canRender: boolean;
  ffmpeg: boolean;
  ffprobe: boolean;
  version: string;
  why: string;
  /**
   * Where a production would actually be finished.
   *
   * THREE ANSWERS, NOT TWO, because "yes" and "no" could not describe the
   * deployment this platform actually runs on. A serverless web node has no
   * ffmpeg and never will, but with a render worker connected the production
   * still finishes — just not here. Collapsing that into `canRender: false`
   * told a customer their video was impossible when it was merely elsewhere.
   */
  via: "local" | "worker" | "none";
}> {
  if (!cached) {
    const v = await run(FFMPEG, ["-version"], 10_000);
    const p = await run(FFPROBE, ["-version"], 10_000);
    cached = {
      ffmpeg: v.ok,
      ffprobe: p.ok,
      version: (v.stdout.split("\n")[0] || "").trim(),
    };
  }
  const canRender = cached.ffmpeg && cached.ffprobe;
  // Read per call, never captured: a worker can be connected after this module
  // was first imported, and a capability answer that cannot change is a
  // capability answer that will be wrong.
  const workerConnected = Boolean((process.env.VIDEO_WORKER_SECRET || "").trim());

  if (!canRender && workerConnected) {
    return {
      canRender: false,
      ...cached,
      via: "worker",
      why: "There is no ffmpeg on this node, but a render worker is configured — productions are queued and finished there. Everything else happens here.",
    };
  }

  return {
    canRender,
    ...cached,
    via: canRender ? "local" : "none",
    why: canRender
      ? `${cached.version} is available on this node.`
      : !cached.ffmpeg && !cached.ffprobe
        // NAME THE PATH THAT EXISTS. This sentence used to point at "the worker
        // container (infra: worker/)" — a directory that was never built. A
        // remedy naming something that does not exist is worse than no remedy:
        // it sends somebody looking for a thing they will not find, and it reads
        // as though the capability is one deployment away when it is not. The
        // real hosted render path on this platform is `ffmpeg-cloud.ts`, gated
        // on FFMPEG_CLOUD_API_KEY, which is what the render queue already uses.
        ? "Neither ffmpeg nor ffprobe is on this node, so nothing can be rendered here. A serverless web deployment has no ffmpeg binary and a short invocation ceiling, so this is expected rather than broken: set FFMPEG_CLOUD_API_KEY to render through the hosted pipeline the render queue already uses, or run the studio where ffmpeg is installed. Everything up to the render — storyboard, routing, pricing and authorisation — works here and is saved."
        : cached.ffmpeg
          ? "ffmpeg is present but ffprobe is not, so a render could not be verified — and an unverified render is not a finished video."
          : "ffprobe is present but ffmpeg is not, so nothing can be rendered.",
  };
}

/** Reset the capability cache. Tests only — a process cannot gain a binary. */
export function __resetRenderCapability(): void { cached = null; }

// ------------------------------------------------------------------ renders
export type RenderOutcome =
  | { ok: true; path: string; probe: ProbeResult; ms: number }
  | { ok: false; error: string; stderr?: string; ms: number };

async function exists(path: string): Promise<boolean> {
  try { await access(path, constants.R_OK); return true; } catch { return false; }
}

/**
 * Run one ffmpeg command and PROVE the file it claims to have written.
 *
 * Exit code 0 is not evidence. ffmpeg exits 0 having written a zero-byte file,
 * a file with no audio stream, and a file whose duration is nothing like what was
 * asked for. So every render here is probed, and a render whose output cannot be
 * probed is a failed render however the process exited.
 */
export async function renderTo(args: string[], outputPath: string, timeoutMs = RENDER_TIMEOUT_MS): Promise<RenderOutcome> {
  const cap = await renderCapability();
  if (!cap.canRender) return { ok: false, error: cap.why, ms: 0 };

  const r = await run(FFMPEG, args, timeoutMs);
  if (!r.ok) {
    return {
      ok: false,
      error: r.timedOut
        ? `The render did not finish within ${Math.round(timeoutMs / 1000)}s. The work has not been lost — it continues on the next pass.`
        : `ffmpeg exited ${r.code === null ? "abnormally" : r.code}.`,
      // The last lines are where ffmpeg puts the actual reason.
      stderr: r.stderr.split("\n").filter(Boolean).slice(-12).join("\n"),
      ms: r.ms,
    };
  }
  if (!(await exists(outputPath))) {
    return { ok: false, error: "ffmpeg reported success but wrote no file.", ms: r.ms };
  }
  const probed = await probeFile(outputPath);
  if (!probed) {
    return { ok: false, error: "ffmpeg wrote a file that could not be read back. It is not a usable video.", ms: r.ms };
  }
  return { ok: true, path: outputPath, probe: probed, ms: r.ms };
}

export async function probeFile(path: string): Promise<ProbeResult | null> {
  const r = await run(FFPROBE, probeArgs(path), 60_000);
  if (!r.ok) return null;
  return parseProbe(r.stdout);
}

/**
 * Measure loudness.
 *
 * ebur128 writes its summary to STDERR and exits 0 — the one fact that made an
 * earlier version of this measurement return nothing at all, because the test
 * read stderr only from the failure branch. Both streams are joined here so that
 * cannot happen again.
 */
export async function measureLoudness(path: string): Promise<{ lufs: number | null; truePeakDb: number | null }> {
  const r = await run(FFMPEG, loudnessArgs(path), 300_000);
  return parseLoudness(`${r.stderr}\n${r.stdout}`);
}

/**
 * FIND THE CUTS IN A CUSTOMER'S OWN VIDEO.
 *
 * This is the whole of the Repurpose Engine's intelligence and there is no AI in
 * it: `select='gt(scene,T)'` scores each frame against the one before it and
 * `metadata=print` writes the timestamp of every frame that scores above the
 * threshold. Measured on a three-shot source joined at 2s and 4s, it returns
 * exactly 2 and 4 — no provider, no key, no per-scene charge beyond CPU.
 *
 * An empty array is "one continuous shot", which is a real answer about a real
 * video. Null is "could not tell" — the distinction `measureBlack` already draws
 * and the one that stops a failed probe from being reported as a finding.
 */
export async function detectCuts(
  path: string,
  threshold = 0.3,
): Promise<number[] | null> {
  // Clamped, because it reaches a filtergraph expression. 0 would mark every
  // frame a cut and 1 could never be exceeded.
  const t = Math.min(0.95, Math.max(0.05, Number(threshold) || 0.3));
  const r = await run(FFMPEG, [
    "-hide_banner", "-nostdin", "-i", path,
    "-filter_complex", `select='gt(scene,${t.toFixed(2)})',metadata=print:file=-`,
    "-f", "null", "-",
  ], 600_000);
  if (!r.ok) return null;
  const out: number[] = [];
  for (const line of `${r.stdout}\n${r.stderr}`.split("\n")) {
    const m = /pts_time:([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (m) {
      const at = Number(m[1]);
      if (Number.isFinite(at) && at > 0) out.push(Math.round(at * 1000) / 1000);
    }
  }
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

/** Measure black frames. Null means "could not tell", never "none". */
export async function measureBlack(path: string): Promise<number | null> {
  const r = await run(FFMPEG, blackDetectArgs(path), 300_000);
  return parseBlackSeconds(`${r.stderr}\n${r.stdout}`);
}
