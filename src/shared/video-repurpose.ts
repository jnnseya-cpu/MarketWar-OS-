/**
 * THE REPURPOSE ENGINE'S SHOT PLANNER.
 *
 * `repurpose_video` is mode L of §04's twelve, declared Phase 3 by `modePhase`
 * and not buildable until now. Of the three modes marked Phase 3 it is the only
 * one that needed capability rather than a different storyboard shape: taking a
 * customer's EXISTING video and re-cutting it is not a variation on generating
 * one.
 *
 * Deliberately pure and deliberately here rather than in the backend: turning a
 * list of cut times into a list of shots has nothing to do with ffmpeg, and a
 * planner that could only be tested by rendering a video would not be tested
 * often enough. `detectCuts` in `video-render-local.ts` finds the times; this
 * decides what to do with them.
 *
 * NO AI AND NO PROVIDER is involved in either half. `select='gt(scene,T)'` scores
 * each frame against the one before it; everything below is arithmetic. A
 * repurposed video costs CPU and nothing else, which is the whole commercial
 * point of the mode.
 */

export type Shot = {
  /** Where this shot starts in the SOURCE, in seconds. */
  startSeconds: number;
  /** How long it runs. */
  seconds: number;
  /** True when this shot came from a detected cut rather than a split or a merge. */
  fromCut: boolean;
};

export type ShotPlanOptions = {
  /** Shorter than this is a flash frame, not a shot, and is merged away. */
  minSeconds?: number;
  /** Longer than this is split, so one long take does not become one long scene. */
  maxSeconds?: number;
  /** Hard ceiling, so a badly-thresholded detection cannot produce 400 scenes. */
  maxShots?: number;
};

export const SHOT_MIN_SECONDS = 1.2;
export const SHOT_MAX_SECONDS = 12;
export const SHOT_MAX_COUNT = 40;

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Turn detected cut times into shots.
 *
 * The rules, and each exists because its absence produces a bad video rather
 * than because it is tidy:
 *
 *   • A shot under `minSeconds` is MERGED FORWARD into the next one. A detector
 *     fires on a flash, a whip pan or a one-frame dissolve, and a 0.2s scene in a
 *     finished cut reads as a glitch.
 *   • A shot over `maxSeconds` is SPLIT into equal pieces. One eight-minute take
 *     is a real answer from the detector and a useless storyboard — the customer
 *     cannot caption or reorder what is one scene.
 *   • The result is capped at `maxShots`, keeping the FIRST ones, because a
 *     threshold set too low turns grain into cuts and nobody wants 400 scenes.
 *
 * An empty `cuts` is not an error: it means one continuous shot, which is then
 * split by `maxSeconds` like any other long take.
 */
export function planShots(
  cuts: readonly number[],
  durationSeconds: number,
  opts: ShotPlanOptions = {},
): Shot[] {
  const duration = Number(durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) return [];

  const minS = Math.max(0.1, Number(opts.minSeconds) || SHOT_MIN_SECONDS);
  const maxS = Math.max(minS, Number(opts.maxSeconds) || SHOT_MAX_SECONDS);
  const maxN = Math.max(1, Math.round(Number(opts.maxShots) || SHOT_MAX_COUNT));

  // Boundaries: the start, every usable cut, the end. Sorted and de-duplicated,
  // because a detector can report the same timestamp twice and two shots of zero
  // length is the kind of thing that divides by zero three functions later.
  const inner = Array.from(new Set(
    (cuts || [])
      .map((c) => Number(c))
      .filter((c) => Number.isFinite(c) && c > 0 && c < duration)
      .map(r3),
  )).sort((a, b) => a - b);

  const bounds = [0, ...inner, r3(duration)];
  const raw: Shot[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const seconds = r3(bounds[i + 1] - bounds[i]);
    if (seconds <= 0) continue;
    raw.push({ startSeconds: bounds[i], seconds, fromCut: i > 0 });
  }
  if (!raw.length) return [];

  // ---- merge the flashes forward
  const merged: Shot[] = [];
  for (const shot of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.seconds < minS) {
      // The short one absorbs the next, keeping its own start: the picture a
      // viewer sees at that moment is the one the cut arrived on.
      prev.seconds = r3(prev.seconds + shot.seconds);
      continue;
    }
    merged.push({ ...shot });
  }
  // A short LAST shot has nothing after it to absorb, so it goes backwards.
  while (merged.length > 1 && merged[merged.length - 1].seconds < minS) {
    const tail = merged.pop() as Shot;
    merged[merged.length - 1].seconds = r3(merged[merged.length - 1].seconds + tail.seconds);
  }

  // ---- split the long takes
  const split: Shot[] = [];
  for (const shot of merged) {
    if (shot.seconds <= maxS) { split.push(shot); continue; }
    const pieces = Math.ceil(shot.seconds / maxS);
    const each = r3(shot.seconds / pieces);
    for (let i = 0; i < pieces; i++) {
      const start = r3(shot.startSeconds + each * i);
      // The last piece takes the remainder, so rounding cannot lose a tail or
      // run past the end of the source.
      const seconds = i === pieces - 1 ? r3(shot.startSeconds + shot.seconds - start) : each;
      if (seconds > 0.05) split.push({ startSeconds: start, seconds, fromCut: shot.fromCut && i === 0 });
    }
  }

  return split.slice(0, maxN);
}

/** One line a person can read about what the detector found. */
export function shotSummary(shots: readonly Shot[], cuts: readonly number[]): string {
  if (!shots.length) return "No shots could be read from this video.";
  const detected = cuts.length;
  const total = shots.reduce((n, s) => n + s.seconds, 0);
  const noun = shots.length === 1 ? "shot" : "shots";
  if (detected === 0) {
    return `One continuous take of ${total.toFixed(1)}s, cut into ${shots.length} ${noun} of even length — no shot changes were detected.`;
  }
  return `${detected} shot change${detected === 1 ? "" : "s"} detected across ${total.toFixed(1)}s, giving ${shots.length} ${noun}.`;
}
