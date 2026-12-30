// THE CANONICAL TIMELINE — the one description of a finished video.
//
// Spec §22 asks for "a versioned canonical timeline schema". This is it, and it
// is deliberately the LOWEST layer of the Video Studio: the animation router,
// the automatic editor, the scene renderer, the assembler and (later) the manual
// editor all read and write this shape and nothing else. Two consequences worth
// being explicit about, because both are defects this repository has shipped
// before:
//
//   ONE SOURCE OF TRUTH FOR TIME. Every position and length in here is an
//   INTEGER FRAME COUNT, never a float second. A timeline measured in seconds
//   accumulates rounding on every clip, and the error shows up as audio drift
//   in the last minute of a long video — the hardest possible place to find it.
//   Seconds exist only at the boundaries (a human types "15 seconds", a provider
//   reports "4.37s of audio"), and `framesFor`/`secondsFor` are the only two
//   places the conversion happens.
//
//   A SCHEMA THAT IS NOT CHECKED IS A SUGGESTION. `validateTimeline` is not
//   decoration; the renderer must refuse to spend money on a timeline that has
//   not passed it. A clip that runs past the end of the timeline, two clips
//   overlapping on one track, a keyframe outside its own clip — each of those
//   renders as a visible defect in a file the customer paid for, and each is
//   cheap to catch here and expensive to catch in ffprobe output.
//
// RELATIONSHIP TO WHAT ALREADY EXISTS, so nothing here becomes a second truth:
//   • `src/shared/creative.ts` FORMAT_DIMENSIONS is for STILL creatives per
//     social platform (Instagram 4:5 at 1080×1350, etc.). This module is for
//     VIDEO frames, which carry a frame rate and an even-dimension constraint
//     that still images do not. They are different concepts, not duplicates.
//   • `src/shared/render-brief.ts` has a narrower `Aspect` (three values) used
//     for pre-spend brief review of a single generative clip. `reviewBrief`
//     already takes `aspect?: string` and narrows internally, so the wider
//     studio set below passes straight through it without a breaking change.

// ------------------------------------------------------------------ versioning
// Bump ONLY on a breaking change to the shape. A stored timeline carries the
// version it was written with, so an older revision can still be read.
export const TIMELINE_SCHEMA_VERSION = 1;

// ------------------------------------------------------------------- the frame
// §05 asks for 16:9, 9:16, 1:1, 4:5, 21:9 and custom.
export type StudioAspect = "16:9" | "9:16" | "1:1" | "4:5" | "21:9" | "custom";
export const STUDIO_ASPECTS: StudioAspect[] = ["16:9", "9:16", "1:1", "4:5", "21:9", "custom"];

// §05 asks for 480p previews, 720p, 1080p and optional 1440p and 4K.
export type StudioQuality = "480p" | "720p" | "1080p" | "1440p" | "2160p";
export const STUDIO_QUALITIES: StudioQuality[] = ["480p", "720p", "1080p", "1440p", "2160p"];

// The dimension table is WRITTEN OUT rather than computed, for one reason: every
// value has to be EVEN. H.264 with yuv420p chroma subsampling rejects an odd
// width or height outright, and a computed ratio produces odd numbers often
// (1080 × 21/9 = 2520 is fine; 480 × 21/9 = 1120 is fine; but a naive round of
// 854.4 for 16:9 at 480p gives 854 only by luck). Writing them down means the
// renderer can never be handed a frame ffmpeg will refuse.
//
// The "p" number is the SHORT side for landscape and square, and the long side
// for portrait — the convention every platform uses (1080p vertical is
// 1080×1920). 21:9 is the EXACT ratio (2520×1080), not the 2560×1080 panel size
// sold as "21:9", because a label that does not match the pixels is the class of
// false claim this platform keeps having to fix.
const FRAME_TABLE: Record<Exclude<StudioAspect, "custom">, Record<StudioQuality, [number, number]>> = {
  "16:9": { "480p": [854, 480], "720p": [1280, 720], "1080p": [1920, 1080], "1440p": [2560, 1440], "2160p": [3840, 2160] },
  "9:16": { "480p": [480, 854], "720p": [720, 1280], "1080p": [1080, 1920], "1440p": [1440, 2560], "2160p": [2160, 3840] },
  "1:1":  { "480p": [480, 480], "720p": [720, 720],  "1080p": [1080, 1080], "1440p": [1440, 1440], "2160p": [2160, 2160] },
  "4:5":  { "480p": [480, 600], "720p": [720, 900],  "1080p": [1080, 1350], "1440p": [1440, 1800], "2160p": [2160, 2700] },
  "21:9": { "480p": [1120, 480], "720p": [1680, 720], "1080p": [2520, 1080], "1440p": [3360, 1440], "2160p": [5040, 2160] },
};

export type FrameSize = { width: number; height: number; label: string };

export function frameSize(
  aspect: StudioAspect,
  quality: StudioQuality,
  custom?: { width: number; height: number },
): FrameSize {
  if (aspect === "custom") {
    // An odd dimension is silently rounded DOWN to even rather than refused:
    // refusing would lose the customer's intent, and rounding up can exceed a
    // provider's maximum. One pixel is not a visible change; a failed encode is.
    const w = Math.max(2, Math.floor((custom?.width || 1920) / 2) * 2);
    const h = Math.max(2, Math.floor((custom?.height || 1080) / 2) * 2);
    return { width: w, height: h, label: `Custom ${w}×${h}` };
  }
  const [width, height] = FRAME_TABLE[aspect][quality];
  return { width, height, label: `${aspect} ${quality} (${width}×${height})` };
}

// 25 is here because European broadcast and most French-market deliverables want
// it; 24 for the cinematic look; 50/60 for motion-heavy sport and gaming cuts.
export const ALLOWED_FPS = [24, 25, 30, 50, 60] as const;
export type Fps = typeof ALLOWED_FPS[number];
export const DEFAULT_FPS: Fps = 30;

// -------------------------------------------------------------- duration presets
// §05's list, in seconds, plus "custom long-form".
export const DURATION_PRESETS_SEC = [15, 30, 60, 90, 120, 300, 600, 900, 1800, 3600] as const;

// §05: "Long videos must be rendered as independently recoverable segments."
// A segment is a unit of work a worker can lose without losing the production.
// 60s is the compromise: short enough that a crashed worker costs at most a
// minute of CPU, long enough that a 60-minute video is 60 segments rather than
// 720 — and the queue, the manifest and the concat list all stay readable.
export const SEGMENT_SECONDS = 60;

export function segmentCount(totalSeconds: number, segmentSeconds = SEGMENT_SECONDS): number {
  return Math.max(1, Math.ceil(Math.max(0, totalSeconds) / Math.max(1, segmentSeconds)));
}

// ------------------------------------------------------------- time conversion
// THE ONLY TWO PLACES SECONDS BECOME FRAMES. Rounding, not flooring: a 4.37s
// narration at 30fps is 131 frames (4.3667s), and flooring to 131 vs rounding to
// 131 happens to agree here, but at 4.39s flooring gives 131 and rounding 132 —
// and the clip must be long enough to contain its own audio or the last word is
// cut. Always round, never floor, for a duration.
export function framesFor(seconds: number, fps: number = DEFAULT_FPS): number {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return 0;
  return Math.max(1, Math.round(s * fps));
}

export function secondsFor(frames: number, fps: number = DEFAULT_FPS): number {
  const f = Number(frames);
  if (!Number.isFinite(f) || f <= 0) return 0;
  return f / fps;
}

// ------------------------------------------------------------------ track kinds
// §17's list, exactly. `visual` is the GENERIC visual track the automatic editor
// writes when it has no reason to distinguish — it is the type used in the
// specification's own canonical example — and the four specific visual types are
// for an editor or router that does need the distinction. `isVisualTrack` is the
// single predicate, so adding a visual type never means hunting for every
// `=== "visual"` comparison.
export const TRACK_TYPES = [
  "visual", "video", "image", "character", "overlay",
  "text", "caption",
  "narration", "dialogue", "music", "sfx",
  "transition",
] as const;
export type TrackType = typeof TRACK_TYPES[number];

const VISUAL_TRACKS = new Set<TrackType>(["visual", "video", "image", "character", "overlay"]);
const AUDIO_TRACKS = new Set<TrackType>(["narration", "dialogue", "music", "sfx"]);

export function isVisualTrack(t: TrackType): boolean { return VISUAL_TRACKS.has(t); }
export function isAudioTrack(t: TrackType): boolean { return AUDIO_TRACKS.has(t); }

// ------------------------------------------------------------ animation methods
// The schema owns this vocabulary because the timeline carries it; the animation
// router (which CHOOSES between them) imports it from here rather than declaring
// its own list. Ordered cheapest-first, which is also §12's routing priority
// read upwards — see ANIMATION_TIER below.
export const ANIMATION_METHODS = [
  "STILL",                // Tier 0 — an image on screen, no inference, no motion
  "EXISTING_VIDEO",       // reuse a compatible video asset the customer already has
  "REUSED_ANIMATION",     // reuse an animation loop already rendered
  "CAMERA_MOTION",        // Tier 1 — deterministic zoom/pan/tilt/Ken Burns (ffmpeg)
  "MOTION_GRAPHICS",      // Tier 1 — programmatic typography/diagrams/charts
  "LAYERED_2_5D",         // Tier 2 — parallax over separated depth layers
  "RIGGED_CHARACTER",     // Tier 3 — skeletal animation from reusable parts
  "TALKING_CHARACTER",    // Tier 4 — audio-driven visemes
  "LOCAL_GENERATIVE",     // Tier 5 — self-hosted image-to-video
  "PREMIUM_GENERATIVE",   // Tier 6 — third-party generative video (Veo/Sora)
] as const;
export type AnimationMethod = typeof ANIMATION_METHODS[number];

// Which spec tier each method belongs to. Two methods share Tier 1 and three
// share Tier 0/reuse, which is why tier is a lookup rather than an index.
export const ANIMATION_TIER: Record<AnimationMethod, number> = {
  STILL: 0, EXISTING_VIDEO: 0, REUSED_ANIMATION: 0,
  CAMERA_MOTION: 1, MOTION_GRAPHICS: 1,
  LAYERED_2_5D: 2,
  RIGGED_CHARACTER: 3,
  TALKING_CHARACTER: 4,
  LOCAL_GENERATIVE: 5,
  PREMIUM_GENERATIVE: 6,
};

// The one method that costs a third party money per second of output. The cost
// controller and the router both key off this rather than a hardcoded string, so
// a seventh tier added later cannot be mistaken for free.
export function isPremiumMethod(m: AnimationMethod): boolean {
  return m === "PREMIUM_GENERATIVE";
}

// --------------------------------------------------------------------- the shape
export type KeyProperty = "scale" | "x" | "y" | "rotation" | "opacity" | "volume";
export const KEY_PROPERTIES: KeyProperty[] = ["scale", "x", "y", "rotation", "opacity", "volume"];

export type Ease = "linear" | "ease-in" | "ease-out" | "ease-in-out";
export const EASES: Ease[] = ["linear", "ease-in", "ease-out", "ease-in-out"];

export type Keyframe = {
  // Frame position RELATIVE TO THE CLIP, not the timeline. A clip that moves
  // keeps its own motion; an absolute keyframe would have to be rewritten on
  // every reorder, and the rewrite is where off-by-one errors live.
  frame: number;
  property: KeyProperty;
  value: number;
  ease?: Ease;
};

/** The number of keyframes one clip may carry. Beyond this is not editing. */
export const MAX_KEYFRAMES_PER_CLIP = 64;

/**
 * Take whatever arrived and return keyframes that are safe to store and render.
 *
 * ONE normaliser, used at EVERY crossing — the storyboard door, the scene store's
 * reader and its writer. The reader and writer both spread the stored object, so
 * a field added to the type flows through them without validation unless it is
 * normalised explicitly, and these values end up inside an FFmpeg expression.
 * (The compiler clamps and formats every value as well. Both layers, because the
 * one that is skipped is always the one that mattered.)
 *
 * Anything malformed is DROPPED rather than corrected to a guess: a keyframe
 * whose property nobody recognises is not a keyframe at 0.
 */
export function normaliseKeyframes(raw: unknown): Keyframe[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Keyframe[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const k = r as Record<string, unknown>;
    const frame = k.frame;
    const value = k.value;
    if (typeof frame !== "number" || !Number.isInteger(frame) || frame < 0 || frame > 1_000_000) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (typeof k.property !== "string" || !KEY_PROPERTIES.includes(k.property as KeyProperty)) continue;
    const ease = typeof k.ease === "string" && EASES.includes(k.ease as Ease) ? (k.ease as Ease) : undefined;
    out.push({ frame, property: k.property as KeyProperty, value, ...(ease ? { ease } : {}) });
    if (out.length >= MAX_KEYFRAMES_PER_CLIP) break;
  }
  return out.length ? out : undefined;
}

export type Transform = {
  scale: number;    // 1 = native
  x: number;        // pixels from centre, positive right
  y: number;        // pixels from centre, positive down
  rotation: number; // degrees, clockwise
  opacity: number;  // 0–1
};

export const IDENTITY_TRANSFORM: Transform = { scale: 1, x: 0, y: 0, rotation: 0, opacity: 1 };

export type TransitionKind = "cut" | "crossfade" | "fade-through-black" | "dip-to-white" | "wipe" | "slide";
export const TRANSITION_KINDS: TransitionKind[] = ["cut", "crossfade", "fade-through-black", "dip-to-white", "wipe", "slide"];

export type Clip = {
  id: string;
  // What is on screen (or in the ear). Absent for a pure text/caption clip,
  // whose content is in `text`.
  assetId?: string;
  // Which scene produced this clip. This is how "regenerate scene 7" finds its
  // clips without rerendering anything else (§14, §35).
  sceneId?: string;
  startFrame: number;
  durationFrames: number;
  // Where in the SOURCE media this clip starts — the trim-in point.
  sourceStartFrame?: number;
  animationMethod?: AnimationMethod;
  transform?: Transform;
  keyframes?: Keyframe[];
  // Text/caption content. Kept on the clip rather than in a separate store so a
  // caption edit touches the timeline and NOTHING else — §14's "changing a
  // caption must not regenerate an image" is a data-model property first and a
  // cache-invalidation rule second.
  text?: string;
  // 0–1, audio tracks only.
  volume?: number;
  // How this clip ENTERS. `frames` is the overlap with the preceding clip; a
  // cut is 0.
  transition?: { kind: TransitionKind; frames: number };
  // Set when the clip's media was reused from cache rather than generated — the
  // reuse rate in §37 is counted from this, not estimated.
  reused?: boolean;
};

export type Track = {
  id: string;
  type: TrackType;
  order: number;      // lower renders first (further back)
  clips: Clip[];
  muted?: boolean;
  locked?: boolean;   // §18 asset/scene locking
  label?: string;
};

export type Timeline = {
  schemaVersion: number;
  projectId: string;
  revision: number;   // optimistic concurrency (§24)
  fps: number;
  width: number;
  height: number;
  durationFrames: number;
  tracks: Track[];
};

// ------------------------------------------------------------------- validation
export type TimelineProblem = {
  path: string;   // e.g. "tracks[1].clips[3].startFrame"
  code: string;
  message: string;
};

export type TimelineValidation =
  | { ok: true; timeline: Timeline; warnings: TimelineProblem[] }
  | { ok: false; errors: TimelineProblem[]; warnings: TimelineProblem[] };

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function clipEndFrame(c: Clip): number {
  return c.startFrame + c.durationFrames;
}

// The last frame any clip occupies. Used to check the declared duration against
// the actual content — a timeline that says 1800 frames but whose clips stop at
// 900 renders 30 seconds of black, which §35 calls out by name.
export function contentEndFrame(t: Timeline): number {
  let end = 0;
  for (const track of t.tracks || []) {
    for (const c of track.clips || []) {
      const e = clipEndFrame(c);
      if (e > end) end = e;
    }
  }
  return end;
}

export function timelineSeconds(t: Timeline): number {
  return secondsFor(t.durationFrames, t.fps);
}

/**
 * Check a timeline before anything is rendered or paid for.
 *
 * Returns errors (the render MUST NOT proceed) separately from warnings (the
 * render may proceed, but a human should see the note). The split matters: a
 * single rule that refuses everything questionable means a customer with a
 * deliberate two seconds of silence at the end cannot render at all.
 */
export function validateTimeline(input: unknown): TimelineValidation {
  const errors: TimelineProblem[] = [];
  const warnings: TimelineProblem[] = [];
  const err = (path: string, code: string, message: string) => errors.push({ path, code, message });
  const warn = (path: string, code: string, message: string) => warnings.push({ path, code, message });

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: [{ path: "", code: "not_an_object", message: "A timeline must be an object." }], warnings };
  }
  const t = input as Record<string, unknown>;

  // --- version
  if (!isInt(t.schemaVersion) || t.schemaVersion < 1) {
    err("schemaVersion", "bad_version", "schemaVersion must be a positive integer.");
  } else if (t.schemaVersion > TIMELINE_SCHEMA_VERSION) {
    // Reading a FUTURE version is the one case that must hard-fail: fields this
    // code does not know about would be silently dropped on the next write, and
    // a silent drop of someone's edit is the worst outcome available.
    err("schemaVersion", "version_ahead",
      `This timeline was written by a newer version of the studio (schema ${t.schemaVersion}; this build understands ${TIMELINE_SCHEMA_VERSION}). Opening it here would discard whatever it carries that this build cannot see.`);
  }

  if (typeof t.projectId !== "string" || !t.projectId.trim()) {
    err("projectId", "missing_project", "A timeline must name the project it belongs to.");
  }
  if (!isInt(t.revision) || t.revision < 0) {
    err("revision", "bad_revision", "revision must be a non-negative integer.");
  }

  // --- frame
  if (!isInt(t.fps) || !(ALLOWED_FPS as readonly number[]).includes(t.fps)) {
    err("fps", "bad_fps", `fps must be one of ${ALLOWED_FPS.join(", ")}.`);
  }
  for (const dim of ["width", "height"] as const) {
    const v = t[dim];
    if (!isInt(v) || v < 2) err(dim, "bad_dimension", `${dim} must be an integer of at least 2 pixels.`);
    else if (v % 2 !== 0) err(dim, "odd_dimension", `${dim} is ${v}, which is odd. H.264 cannot encode an odd dimension — every frame size the studio offers is even.`);
  }

  if (!isInt(t.durationFrames) || t.durationFrames < 1) {
    err("durationFrames", "bad_duration", "durationFrames must be a positive integer. Time in a timeline is counted in whole frames, never in seconds.");
  }

  // --- tracks
  if (!Array.isArray(t.tracks)) {
    err("tracks", "no_tracks", "A timeline must have a tracks array.");
    return { ok: false, errors, warnings };
  }
  if (t.tracks.length === 0) {
    err("tracks", "empty", "A timeline with no tracks renders nothing.");
  }

  const duration = isInt(t.durationFrames) ? t.durationFrames : 0;
  const trackIds = new Set<string>();
  const orders = new Set<number>();
  const clipIds = new Set<string>();
  let visualClips = 0;

  t.tracks.forEach((rawTrack, ti) => {
    const tp = `tracks[${ti}]`;
    if (!rawTrack || typeof rawTrack !== "object" || Array.isArray(rawTrack)) {
      err(tp, "bad_track", "A track must be an object."); return;
    }
    const track = rawTrack as Record<string, unknown>;

    if (typeof track.id !== "string" || !track.id.trim()) err(`${tp}.id`, "missing_id", "A track needs an id.");
    else if (trackIds.has(track.id)) err(`${tp}.id`, "duplicate_track_id", `Two tracks share the id "${track.id}".`);
    else trackIds.add(track.id);

    const type = track.type as TrackType;
    if (!(TRACK_TYPES as readonly string[]).includes(String(type))) {
      err(`${tp}.type`, "bad_track_type", `"${String(track.type)}" is not a track type. Valid: ${TRACK_TYPES.join(", ")}.`);
    }

    if (!isInt(track.order) || track.order < 0) err(`${tp}.order`, "bad_order", "order must be a non-negative integer.");
    else if (orders.has(track.order)) {
      // Two tracks at the same order means the render stacking depends on array
      // position, which is not stable across a reorder — a silent visual change.
      err(`${tp}.order`, "duplicate_order", `Two tracks both claim order ${track.order}. Stacking would then depend on array position, which changes when tracks are reordered.`);
    } else orders.add(track.order);

    if (!Array.isArray(track.clips)) { err(`${tp}.clips`, "no_clips", "A track must have a clips array."); return; }

    // Overlap is checked on a sorted copy, so an unsorted clips array is not
    // itself an error — the editor may append and sort later.
    const sorted = (track.clips as unknown[])
      .map((c, i) => ({ c: c as Record<string, unknown>, i }))
      .filter((x) => x.c && typeof x.c === "object")
      .sort((a, b) => Number(a.c.startFrame ?? 0) - Number(b.c.startFrame ?? 0));

    let prevEnd = -1;
    let prevId = "";
    for (const { c, i } of sorted) {
      const cp = `${tp}.clips[${i}]`;

      if (typeof c.id !== "string" || !c.id.trim()) err(`${cp}.id`, "missing_id", "A clip needs an id.");
      else if (clipIds.has(c.id)) err(`${cp}.id`, "duplicate_clip_id", `Clip id "${c.id}" is used more than once. Ids must be unique across the whole timeline, not just within a track, or "regenerate this clip" is ambiguous.`);
      else clipIds.add(c.id);

      const start = c.startFrame;
      const dur = c.durationFrames;
      let startOk = true, durOk = true;

      if (!isInt(start) || start < 0) { err(`${cp}.startFrame`, "bad_start", "startFrame must be a non-negative integer frame."); startOk = false; }
      if (!isInt(dur) || dur < 1) { err(`${cp}.durationFrames`, "bad_clip_duration", "durationFrames must be a positive integer frame count."); durOk = false; }

      if (startOk && durOk && duration > 0) {
        const end = (start as number) + (dur as number);
        if (end > duration) {
          err(`${cp}`, "past_end",
            `This clip ends at frame ${end} but the timeline is ${duration} frames long. The renderer would cut it mid-shot.`);
        }
      }

      if (c.sourceStartFrame !== undefined && (!isInt(c.sourceStartFrame) || c.sourceStartFrame < 0)) {
        err(`${cp}.sourceStartFrame`, "bad_source_start", "sourceStartFrame must be a non-negative integer frame.");
      }

      if (c.animationMethod !== undefined && !(ANIMATION_METHODS as readonly string[]).includes(String(c.animationMethod))) {
        err(`${cp}.animationMethod`, "bad_method", `"${String(c.animationMethod)}" is not an animation method.`);
      }

      if (c.transform !== undefined) {
        const tr = c.transform as Record<string, unknown>;
        if (!tr || typeof tr !== "object") err(`${cp}.transform`, "bad_transform", "transform must be an object.");
        else {
          for (const k of ["scale", "x", "y", "rotation", "opacity"] as const) {
            if (tr[k] !== undefined && !isFiniteNum(tr[k])) err(`${cp}.transform.${k}`, "bad_transform_value", `transform.${k} must be a finite number.`);
          }
          if (isFiniteNum(tr.opacity) && (tr.opacity < 0 || tr.opacity > 1)) err(`${cp}.transform.opacity`, "opacity_range", "opacity must be between 0 and 1.");
          if (isFiniteNum(tr.scale) && tr.scale <= 0) err(`${cp}.transform.scale`, "scale_range", "scale must be greater than 0.");
        }
      }

      if (c.volume !== undefined && (!isFiniteNum(c.volume) || c.volume < 0 || c.volume > 1)) {
        err(`${cp}.volume`, "volume_range", "volume must be between 0 and 1.");
      }

      if (c.keyframes !== undefined) {
        if (!Array.isArray(c.keyframes)) err(`${cp}.keyframes`, "bad_keyframes", "keyframes must be an array.");
        else {
          const seen = new Set<string>();
          (c.keyframes as unknown[]).forEach((rawK, ki) => {
            const kp = `${cp}.keyframes[${ki}]`;
            const k = rawK as Record<string, unknown>;
            if (!k || typeof k !== "object") { err(kp, "bad_keyframe", "A keyframe must be an object."); return; }
            if (!isInt(k.frame) || k.frame < 0) err(`${kp}.frame`, "bad_keyframe_frame", "A keyframe's frame must be a non-negative integer.");
            else if (durOk && (k.frame as number) >= (dur as number)) {
              err(`${kp}.frame`, "keyframe_past_clip",
                `This keyframe is at frame ${k.frame} of a clip that is only ${dur} frames long. Keyframe positions are relative to the clip, not the timeline.`);
            }
            if (!(KEY_PROPERTIES as string[]).includes(String(k.property))) err(`${kp}.property`, "bad_keyframe_property", `"${String(k.property)}" is not an animatable property.`);
            if (!isFiniteNum(k.value)) err(`${kp}.value`, "bad_keyframe_value", "A keyframe's value must be a finite number.");
            const sig = `${k.property}@${k.frame}`;
            if (seen.has(sig)) err(kp, "duplicate_keyframe", `Two keyframes set ${String(k.property)} at frame ${String(k.frame)}; which one wins would depend on array order.`);
            else seen.add(sig);
            if (k.ease !== undefined && !["linear", "ease-in", "ease-out", "ease-in-out"].includes(String(k.ease))) {
              err(`${kp}.ease`, "bad_ease", `"${String(k.ease)}" is not an easing curve.`);
            }
          });
        }
      }

      if (c.transition !== undefined) {
        const tn = c.transition as Record<string, unknown>;
        if (!tn || typeof tn !== "object") err(`${cp}.transition`, "bad_transition", "transition must be an object.");
        else {
          if (!(TRANSITION_KINDS as string[]).includes(String(tn.kind))) err(`${cp}.transition.kind`, "bad_transition_kind", `"${String(tn.kind)}" is not a transition.`);
          if (!isInt(tn.frames) || tn.frames < 0) err(`${cp}.transition.frames`, "bad_transition_frames", "transition.frames must be a non-negative integer.");
          else if (durOk && (tn.frames as number) >= (dur as number)) {
            err(`${cp}.transition.frames`, "transition_longer_than_clip",
              `A ${tn.frames}-frame transition into a ${dur}-frame clip would consume the whole shot.`);
          }
        }
      }

      // Overlap. The transition track is exempt BY DESIGN — an overlap is what a
      // transition is. Everywhere else, two clips at once on one track means the
      // renderer picks by array order, which is not a decision anybody made.
      if (startOk && durOk && type !== "transition") {
        if ((start as number) < prevEnd) {
          err(cp, "overlap",
            `This clip starts at frame ${start}, but "${prevId}" on the same track runs to frame ${prevEnd}. Two clips cannot occupy one track at the same time — put the second on its own track, or use a transition.`);
        }
        prevEnd = (start as number) + (dur as number);
        prevId = String(c.id ?? `clips[${i}]`);
      }

      if (isVisualTrack(type)) visualClips += 1;
    }
  });

  if (visualClips === 0 && errors.length === 0) {
    warn("tracks", "no_visual",
      "Nothing is on screen — this timeline has audio and/or captions but no visual clip, so it would render as black.");
  }

  // Declared duration against actual content.
  if (duration > 0 && errors.length === 0) {
    const end = contentEndFrame(input as Timeline);
    if (end === 0) {
      warn("durationFrames", "no_content", "The timeline declares a duration but contains no clips.");
    } else if (end < duration) {
      const fps = isInt(t.fps) ? (t.fps as number) : DEFAULT_FPS;
      const gap = secondsFor(duration - end, fps);
      // A fade-out tail is legitimate; a 30-second tail almost never is. Warn
      // either way and let the QC pass and the human decide.
      warn("durationFrames", "trailing_gap",
        `The last clip ends ${gap.toFixed(2)}s before the declared end, so the video finishes with ${gap.toFixed(2)}s of nothing. That is correct for a deliberate fade-out and wrong for everything else.`);
    }
  }

  if (errors.length) return { ok: false, errors, warnings };
  return { ok: true, timeline: input as Timeline, warnings };
}

// ------------------------------------------------------------------ construction
export function emptyTimeline(input: {
  projectId: string;
  aspect?: StudioAspect;
  quality?: StudioQuality;
  custom?: { width: number; height: number };
  fps?: Fps;
}): Timeline {
  const size = frameSize(input.aspect || "16:9", input.quality || "1080p", input.custom);
  return {
    schemaVersion: TIMELINE_SCHEMA_VERSION,
    projectId: input.projectId,
    revision: 1,
    fps: input.fps || DEFAULT_FPS,
    width: size.width,
    height: size.height,
    durationFrames: 1,
    tracks: [],
  };
}

// A compact, human-readable summary for logs, the render queue and the API —
// never for a customer-facing claim, because it says nothing about quality.
export function describeTimeline(t: Timeline): string {
  const clips = t.tracks.reduce((n, tr) => n + tr.clips.length, 0);
  const premium = t.tracks.reduce(
    (n, tr) => n + tr.clips.filter((c) => c.animationMethod && isPremiumMethod(c.animationMethod)).length, 0);
  const secs = timelineSeconds(t);
  return `${secs.toFixed(2)}s · ${t.width}×${t.height} @ ${t.fps}fps · ${t.tracks.length} track(s) · ${clips} clip(s)` +
    (premium ? ` · ${premium} premium-generated` : " · no premium generation");
}
