// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// THE QUALITY GATE — §19.
//
// A production is not finished when ffmpeg exits 0. ffmpeg exits 0 for a file
// that is silent, a file that is the wrong length, a file whose last scene is
// missing and a file that is ninety seconds of black. §19 asks for an automated
// check of resolution, duration, audio presence, loudness, black frames and
// corruption, and that a failure produces "a diagnosable report", not a retry.
//
// THE FINDING THIS MODULE EXISTS BECAUSE OF.
//
// Three scenes of 3.5 seconds should give 10.500s. The real renders gave:
//
//     filter concat  10.560s   (+0.060)
//     stream copy    10.521s   (+0.021)
//
// Neither is a bug. AAC encodes in frames of 1024 samples, so at 48 kHz the
// audio length quantises to 21.333 ms, and `apad` rounds each segment UP to the
// next whole frame. Three segments can therefore accumulate three frames of
// padding, plus up to one video frame at the end.
//
// A magic tolerance would hide that. `durationTolerance()` DERIVES it:
//
//     segments × (1024 / sampleRate)  +  (1 / fps)
//
// For the measurement above: 3 × 0.02133 + 0.0333 = 0.097s. Both results fit,
// and a genuinely truncated render — a missing scene is seconds, not
// milliseconds — does not. That is the difference between a check that passes
// because the work is right and a check that passes because the threshold was
// chosen until it did.

import { type ProbeResult, parseLoudness } from "@/backend/video-compose";

/** AAC's frame size. The reason an audio stream is never exactly the length you asked for. */
export const AAC_FRAME_SAMPLES = 1024;

/**
 * How far a finished file may sit from its intended length before something is
 * actually wrong. Derived, per the note above — never a constant.
 */
export function durationTolerance(opts: { segments: number; fps: number; sampleRate?: number }): number {
  const segments = Math.max(1, Math.round(Number(opts.segments) || 1));
  const fps = Number(opts.fps) > 0 ? Number(opts.fps) : 30;
  const rate = Number(opts.sampleRate) > 0 ? Number(opts.sampleRate) : 48000;
  const audioQuantum = AAC_FRAME_SAMPLES / rate;      // 21.33 ms at 48 kHz
  const videoQuantum = 1 / fps;                        // 33.33 ms at 30 fps
  // Floored at 50 ms: below that, container timestamp rounding alone can trip a
  // check, and a 50 ms error in a finished video is not a defect anybody can see.
  return Math.max(0.05, segments * audioQuantum + videoQuantum);
}

export type QcSeverity = "fail" | "warn" | "info";

export type QcFinding = {
  check: string;
  severity: QcSeverity;
  /** What was wrong, in words a person can act on. */
  message: string;
  /** What was measured and what was expected, so the report is diagnosable. */
  measured?: string;
  expected?: string;
};

export type QcReport = {
  pass: boolean;
  findings: QcFinding[];
  /** The numbers the checks ran against, so a report can be re-read later. */
  measured: {
    durationSec: number;
    width: number;
    height: number;
    fps: number;
    bytes: number;
    hasAudio: boolean;
    lufs: number | null;
    truePeakDb: number | null;
    blackSeconds: number | null;
  };
  summary: string;
};

// Broadcast and platform loudness. −14 LUFS is what YouTube, Spotify and most
// social platforms normalise to; anything quieter than −20 gets turned up by the
// platform and anything louder than −9 gets turned down, both of which change the
// mix the customer approved.
export const TARGET_LUFS = -14;
export const LUFS_TOLERANCE = 6;        // −20 … −8 passes
export const MAX_TRUE_PEAK_DB = -1;     // above this, lossy transcodes clip

export type QcInput = {
  probe: ProbeResult;
  /** What the timeline says this file should be. */
  expect: {
    durationSec: number;
    width: number;
    height: number;
    fps: number;
    /** How many segments were concatenated — the tolerance depends on it. */
    segments: number;
    /** False for a deliberately silent production. */
    expectAudio?: boolean;
  };
  /** Raw stderr from `ffmpeg -af ebur128`, if loudness was measured. */
  loudnessStderr?: string;
  /**
   * Already-parsed loudness, for a caller that measured it itself.
   *
   * This exists because the alternative was worse: the director had measured
   * loudness properly and then re-serialised the numbers back into a fake
   * ebur128 line for this function to re-parse — and where true peak had NOT
   * been measured it wrote `0` into that line, which came out the other side as
   * a confident "True peak is 0.0 dBTP" warning about a measurement nobody took.
   * A null here stays null and is simply not checked.
   */
  loudness?: { lufs: number | null; truePeakDb: number | null };
  /** Seconds of detected black, from `blackdetect`, if it was run. */
  blackSeconds?: number | null;
};

export function runQc(input: QcInput): QcReport {
  const p = input.probe;
  const e = input.expect;
  const findings: QcFinding[] = [];
  const expectAudio = e.expectAudio !== false;

  // ---- 1. Is there a video stream at all? Everything else is meaningless without it.
  if (!p.hasVideo) {
    findings.push({ check: "video_stream", severity: "fail", message: "The finished file has no video stream. The render produced an audio-only file." });
  }

  // ---- 2. Frame size. An exact match, because the timeline chose it and h264
  // cannot carry an odd dimension — a mismatch means the wrong profile was used.
  if (p.hasVideo && (p.width !== e.width || p.height !== e.height)) {
    findings.push({
      check: "resolution", severity: "fail",
      message: `The finished video is ${p.width}×${p.height} but this production is set to ${e.width}×${e.height}.`,
      measured: `${p.width}×${p.height}`, expected: `${e.width}×${e.height}`,
    });
  }

  // ---- 3. Frame rate, to a frame.
  if (p.hasVideo && Math.abs(p.fps - e.fps) > 0.5) {
    findings.push({
      check: "fps", severity: "fail",
      message: `The finished video runs at ${p.fps.toFixed(2)} fps but this production is set to ${e.fps} fps.`,
      measured: `${p.fps.toFixed(2)} fps`, expected: `${e.fps} fps`,
    });
  }

  // ---- 4. Duration, against the DERIVED tolerance.
  const tol = durationTolerance({ segments: e.segments, fps: e.fps, sampleRate: p.sampleRate || 48000 });
  const drift = p.durationSec - e.durationSec;
  if (Math.abs(drift) > tol) {
    // A short file is the serious one: it means content is missing. A long file
    // is usually padding, so it is a warning unless it is badly long.
    const short = drift < 0;
    findings.push({
      check: "duration",
      severity: short || Math.abs(drift) > tol * 4 ? "fail" : "warn",
      message: short
        ? `The finished video is ${Math.abs(drift).toFixed(3)}s SHORTER than the timeline. Content is missing — check whether every scene rendered.`
        : `The finished video is ${drift.toFixed(3)}s longer than the timeline.`,
      measured: `${p.durationSec.toFixed(3)}s`,
      expected: `${e.durationSec.toFixed(3)}s ± ${tol.toFixed(3)}s (${e.segments} segment(s) at ${e.fps} fps)`,
    });
  }

  // ---- 5. Audio presence. The single most common silent failure: a video that
  // plays perfectly and says nothing.
  if (expectAudio && !p.hasAudio) {
    findings.push({ check: "audio_stream", severity: "fail", message: "The finished video has no audio stream. The narration did not reach the assembly." });
  }
  if (expectAudio && p.hasAudio && p.channels < 1) {
    findings.push({ check: "audio_channels", severity: "fail", message: "The audio stream carries no channels." });
  }

  // ---- 6. Loudness, when it was measured.
  const loud = input.loudness
    ?? (input.loudnessStderr ? parseLoudness(input.loudnessStderr) : { lufs: null, truePeakDb: null });
  if (expectAudio && loud.lufs !== null) {
    const off = loud.lufs - TARGET_LUFS;
    if (Math.abs(off) > LUFS_TOLERANCE) {
      findings.push({
        check: "loudness",
        // A warning, not a failure: the file plays, and platforms normalise. But
        // it is reported, because −37 LUFS is a video nobody can hear.
        severity: "warn",
        message: off < 0
          ? `The audio is ${Math.abs(off).toFixed(1)} LU quieter than the ${TARGET_LUFS} LUFS platforms normalise to. Viewers will reach for the volume.`
          : `The audio is ${off.toFixed(1)} LU louder than the ${TARGET_LUFS} LUFS platforms normalise to, so it will be turned down on playback.`,
        measured: `${loud.lufs.toFixed(1)} LUFS`, expected: `${TARGET_LUFS} ± ${LUFS_TOLERANCE} LUFS`,
      });
    }
  }
  if (loud.truePeakDb !== null && loud.truePeakDb > MAX_TRUE_PEAK_DB) {
    findings.push({
      check: "true_peak", severity: "warn",
      message: `True peak is ${loud.truePeakDb.toFixed(1)} dBTP. Above ${MAX_TRUE_PEAK_DB} dBTP a lossy transcode can clip.`,
      measured: `${loud.truePeakDb.toFixed(1)} dBTP`, expected: `≤ ${MAX_TRUE_PEAK_DB} dBTP`,
    });
  }

  // ---- 7. Black frames. A whole black video is a failure; some black is a note.
  const black = input.blackSeconds ?? null;
  if (black !== null && p.durationSec > 0) {
    const share = black / p.durationSec;
    if (share > 0.5) {
      findings.push({
        check: "black_frames", severity: "fail",
        message: `${(share * 100).toFixed(0)}% of the finished video is black. The images did not reach the render.`,
        measured: `${black.toFixed(1)}s black of ${p.durationSec.toFixed(1)}s`,
      });
    } else if (share > 0.1) {
      findings.push({
        check: "black_frames", severity: "warn",
        message: `${(share * 100).toFixed(0)}% of the finished video is black.`,
        measured: `${black.toFixed(1)}s black of ${p.durationSec.toFixed(1)}s`,
      });
    }
  }

  // ---- 8. Is there a file at all? A zero-byte or near-zero output exits 0 too.
  if (p.bytes < 1024) {
    findings.push({ check: "file_size", severity: "fail", message: `The finished file is ${p.bytes} bytes. Nothing was written.`, measured: `${p.bytes} bytes` });
  }

  // ---- 9. Pixel format, because this is what makes a file play everywhere.
  if (p.hasVideo && p.pixelFormat && p.pixelFormat !== "yuv420p") {
    findings.push({
      check: "pixel_format", severity: "warn",
      message: `The video is ${p.pixelFormat}, not yuv420p. Some players and most social platforms will not decode it.`,
      measured: p.pixelFormat, expected: "yuv420p",
    });
  }

  const fails = findings.filter((f) => f.severity === "fail");
  const warns = findings.filter((f) => f.severity === "warn");
  return {
    pass: fails.length === 0,
    findings,
    measured: {
      durationSec: p.durationSec, width: p.width, height: p.height, fps: p.fps,
      bytes: p.bytes, hasAudio: p.hasAudio,
      lufs: loud.lufs, truePeakDb: loud.truePeakDb, blackSeconds: black,
    },
    summary: fails.length
      ? `${fails.length} problem(s) that stop this being finished: ${fails.map((f) => f.check).join(", ")}.`
      : warns.length
        ? `Passed, with ${warns.length} note(s): ${warns.map((f) => f.check).join(", ")}.`
        : `Passed every check — ${p.width}×${p.height}, ${p.fps.toFixed(0)} fps, ${p.durationSec.toFixed(2)}s${p.hasAudio ? ", with audio" : ""}.`,
  };
}

/** ffmpeg arguments that measure black frames. Run alongside the loudness pass. */
export function blackDetectArgs(path: string): string[] {
  return [
    "-hide_banner", "-nostdin", "-i", path,
    "-vf", "blackdetect=d=0.2:pic_th=0.98:pix_th=0.10",
    "-an", "-f", "null", "-",
  ];
}

/**
 * Total seconds of black, from blackdetect's stderr.
 *
 * Returns null when the filter did not report — which is NOT the same as zero
 * black, and must not be reported as a pass. The loudness parser taught this
 * lesson the hard way: a check that silently reports nothing is worse than one
 * that reports wrongly, because there is nothing to disbelieve.
 */
export function parseBlackSeconds(stderr: string): number | null {
  const text = String(stderr || "");

  // Any reported run is the answer, summed. Real output, confirmed against a
  // deliberately black clip:
  //   [blackdetect @ 0x7f94dc000dc0] black_start:0 black_end:3.96 black_duration:3.96
  let total = 0;
  let found = false;
  const re = /black_start:([\d.]+)\s+black_end:([\d.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const a = Number(m[1]); const b = Number(m[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) { total += b - a; found = true; }
  }
  if (found) return total;

  // NOTHING REPORTED — and the first version of this function got the next line
  // wrong. Searching stderr for the word "blackdetect" looked like a sensible way
  // to ask "did the filter run?", and it is not: the filter prints its name ONLY
  // when it finds black, so a perfectly clean video returned null, meaning "could
  // not tell", for every single render. The check reported nothing, which is
  // worse than reporting wrongly, because there is nothing to disbelieve.
  //
  // What actually distinguishes the two cases is whether the PASS FINISHED.
  // ffmpeg writes a progress line carrying `time=` for every completed run, so
  // its presence means the whole file was decoded and no black was found — zero,
  // reportable — and its absence means the measurement never happened.
  if (/\btime=\s*\d/.test(text) || /\bLsize=/.test(text)) return 0;
  return null;
}
