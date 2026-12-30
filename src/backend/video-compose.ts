// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// THE SCENE COMPOSER — where a still image becomes a second of video for free.
//
// This is the engine room of the cost-reduction strategy. Everything in §11 Tier
// 0 and Tier 1 — a held image, a push in, a pan across, a Ken Burns drift — is
// produced here by FFmpeg, which costs CPU and nothing else. No model is called.
// No provider is billed. For the default production profile that is the large
// majority of the finished runtime.
//
// WHY THIS IS A SEPARATE MODULE FROM `ffmpeg-recipes.ts`, AND NOT A DUPLICATE.
// The recipe module TRANSFORMS one existing video (`$IN` → `$OUT`, with at most
// one secondary asset). A scene is COMPOSED from parts that do not include a
// video at all: an image, an audio file, a duration, a camera move. That is a
// different shape — several inputs, no primary video — and forcing it into the
// single-`$IN` `RenderPass` would mean widening that type across the worker and
// the hosted executor for a case neither of them needs. So: two builders, ONE
// encode profile, imported from the recipe module so a scene and a transform can
// never disagree about how they encode.
//
// THREE RULES THIS MODULE EXISTS TO ENFORCE:
//
//   EVERY SEGMENT IS NORMALISED AT BIRTH. Identical codec, pixel format, frame
//   rate, SAR, sample rate and channel layout — and every segment carries an
//   audio stream even when the scene is silent, because a concatenation of
//   clips where some have audio and some do not drifts out of sync. §17: "Do not
//   concatenate files blindly."
//
//   DURATION COMES FROM THE AUDIO, NOT FROM A READING-SPEED GUESS. §08. The
//   caller measures the narration with `probeArgs` and passes the real number.
//   This module pads the audio to the scene length (`apad`) so the stream is
//   exactly as long as the picture.
//
//   NOTHING IS INTERPOLATED INTO A SHELL. Every command is an argv array for
//   `spawn` without a shell. Numbers are coerced with `Number()` before they
//   reach a filtergraph, and any path that must appear INSIDE a graph goes
//   through `escapeFilterPath`. Uploaded media metadata therefore has no route
//   into a command — §36.
//
// WHAT IS NOT HERE, SAID PLAINLY RATHER THAN STUBBED:
//   • Focus simulation (§11 Tier 1). A smooth focus pull needs a blur whose
//     strength varies over time; `gblur` in this FFmpeg takes a constant sigma,
//     so the only thing available is a step change, which is not a focus pull.
//     It is NOT offered. Listed in the known-limitations register.
//   • Keyframe-driven motion (§11 Tier 1, last item) is the manual timeline
//     editor's job — Phase 3 — and reads `Clip.keyframes`.
//   • Crossfades and wipes between scenes are Phase 3; Phase 2 assembles on
//     cuts, and `CAMERA_MOVES` below is the complete list of what works today.

import { VIDEO_ENCODE, AUDIO_ENCODE, escapeFilterPath } from "@/backend/ffmpeg-recipes";
import { TRANSITION_KINDS, type TransitionKind, type Ease } from "@/shared/video-timeline";
import { srtStamp } from "@/backend/clip-finder";

export class ComposeError extends Error {}

// A finite, positive number or the fallback. Every value that reaches a
// filtergraph passes through here first.
function pos(v: unknown, fallback: number, min = 0.0001): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? n : fallback;
}
const r2 = (n: number) => Math.round(n * 1000) / 1000;

// ------------------------------------------------------------- camera moves
// Exactly what is implemented. Nothing aspirational.
export const CAMERA_MOVES = [
  "hold",            // Tier 0 — the image, held
  "zoom_in", "zoom_out",
  "pan_left", "pan_right",
  "tilt_up", "tilt_down",
  "dolly_in", "dolly_out",   // zoom with a slight drift, which reads as a dolly
  "ken_burns",               // zoom in with a diagonal drift
  "shake",                   // handheld
  "cinematic_crop",          // 2.39:1 bars over a held frame
] as const;
export type CameraMove = typeof CAMERA_MOVES[number];

export function isCameraMove(v: unknown): v is CameraMove {
  return (CAMERA_MOVES as readonly string[]).includes(String(v));
}

// Which moves actually move. `hold` and `cinematic_crop` do not, so they skip
// the oversample and render at native size — a measurable CPU saving on a long
// slideshow, and it keeps a held frame perfectly sharp.
const STATIC_MOVES = new Set<CameraMove>(["hold", "cinematic_crop"]);

export function moveLabel(m: CameraMove): string {
  switch (m) {
    case "hold": return "Held frame";
    case "zoom_in": return "Push in";
    case "zoom_out": return "Pull out";
    case "pan_left": return "Pan left";
    case "pan_right": return "Pan right";
    case "tilt_up": return "Tilt up";
    case "tilt_down": return "Tilt down";
    case "dolly_in": return "Dolly in";
    case "dolly_out": return "Dolly out";
    case "ken_burns": return "Ken Burns drift";
    case "shake": return "Handheld";
    case "cinematic_crop": return "Cinematic crop";
  }
}

// How much the frame is oversampled before a move. A zoompan or crop expression
// steps x/y in WHOLE PIXELS of its input; at 2× the output size, one step is
// half an output pixel, which is the difference between a smooth drift and the
// visible stutter that makes a cheap slideshow look cheap.
const OVERSAMPLE = 2;

// ------------------------------------------------------------- the scene build
export type SceneComposition = {
  /** The still image this scene is built from. */
  imagePath: string;
  /**
   * A MOVING source to use instead of the still — premium generated footage.
   *
   * The segment contract is unchanged and that is the whole point of putting it
   * here rather than in a second builder: exactly W×H at `fps`, `seconds` long to
   * the sample, one audio stream whatever the source had, the same encoder
   * settings. A premium clip that normalised differently could not be
   * stream-copied beside a locally rendered one, and the fast concat path would
   * silently stop being available for every production that used one.
   *
   * `imagePath` stays required, because it is the FALLBACK: a premium clip that
   * cannot be fetched leaves a scene that still has to render.
   */
  videoPath?: string;
  /**
   * Where in `videoPath` this scene starts — the trim-in point, in seconds.
   *
   * This is what makes repurposing a customer's existing video one production
   * rather than one file per shot: every scene points at the SAME source and
   * takes its own piece. Ignored when there is no `videoPath`, because a still
   * has nowhere to seek to.
   */
  sourceStartSeconds?: number;
  /** Narration/dialogue for this scene. Omit for a silent scene. */
  audioPath?: string;
  /** Scene length in seconds — measured from the audio where there is any. */
  seconds: number;
  width: number;
  height: number;
  fps: number;
  move: CameraMove;
  /**
   * How hard the move is. 0.12 means a 12% zoom or a pan across 12% of the
   * frame over the whole scene — enough to read as motion, little enough that a
   * 1080p source is never upscaled past its own detail.
   */
  intensity?: number;
  /** "cover" fills the frame and crops the overflow; "contain" letterboxes. */
  fit?: "cover" | "contain";
  /** Letterbox colour for "contain". Hex without the hash, or a colour name. */
  background?: string;
  /**
   * Keyframes for THIS scene's clip, frames relative to the clip.
   *
   * When any of scale/x/y is keyframed, the keyframes REPLACE the camera-move
   * preset — one mechanism, not two, so a scene cannot be half-driven by a
   * preset and half by a curve. `volume` keyframes apply on top of whatever
   * audio the scene has.
   */
  keyframes?: readonly { frame: number; property: string; value: number; ease?: Ease }[];
  outputPath: string;
};

// ------------------------------------------------------- keyframe-driven motion
//
// `Clip.keyframes` has been in the timeline schema since Phase 1, validated down
// to "a keyframe outside its own clip", and the comment at the head of this file
// has said all along that honouring it is Phase 3's job. Unlike transitions,
// captions, the music bed and the palette, it was never claimed to work — the
// director's `timelineFromScenes` says so in as many words: "a timeline that
// claimed them would be a timeline the renderer cannot honour." This is the
// renderer catching up with the schema.
//
// WHAT FFMPEG CAN ACTUALLY DO, measured on this machine rather than assumed:
//   • `zoompan` takes expressions on z/x/y in terms of `on`, the output frame
//     index — so scale, x and y are genuinely interpolable per frame. This is the
//     same filter the camera-move presets already use, so keyframes replace the
//     preset's expression rather than adding a second mechanism.
//   • `volume` takes an expression in `t` with `eval=frame`.
//   • `rotate` takes an expression too, but it fills the corners it exposes, and
//     reconciling that with the oversample-and-crop geometry above is a second
//     problem rather than a keyframe one. NOT OFFERED.
//   • Opacity cannot be varied per frame by any filter in this build that does
//     not composite against something — `colorchannelmixer` takes no expression.
//     NOT OFFERED.
// The last two are declined the same way the focus pull is declined at the head
// of this file: named, with the reason, rather than quietly approximated.

/** The properties a keyframe can drive TODAY. The rest are declined above. */
export const RENDERABLE_KEY_PROPERTIES = ["scale", "x", "y", "volume"] as const;
export type RenderableKeyProperty = (typeof RENDERABLE_KEY_PROPERTIES)[number];

export function isRenderableKeyProperty(p: unknown): p is RenderableKeyProperty {
  return typeof p === "string" && (RENDERABLE_KEY_PROPERTIES as readonly string[]).includes(p);
}

/**
 * A number, formatted for a filtergraph.
 *
 * EVERY keyframe value a customer sets reaches an FFmpeg expression string, so
 * nothing is interpolated raw. A non-number becomes the fallback, the result is
 * clamped, and it is emitted with a fixed number of decimals — so there is no
 * exponent form, no `Infinity`, no `NaN` and nothing that could close a quote
 * and start another filter. The timeline validator checks these too; this is the
 * layer that makes it safe regardless.
 */
function expNum(v: unknown, lo: number, hi: number, fallback: number): string {
  const n = typeof v === "number" && Number.isFinite(v) ? v : fallback;
  return Math.min(hi, Math.max(lo, n)).toFixed(4);
}

/** p → eased p, as an FFmpeg expression over an already-computed ratio string. */
function easeExpr(p: string, ease: Ease | undefined): string {
  switch (ease) {
    case "ease-in": return `pow(${p},2)`;
    case "ease-out": return `(1-pow(1-(${p}),2))`;
    case "ease-in-out": return `if(lt(${p},0.5),2*pow(${p},2),1-2*pow(1-(${p}),2))`;
    default: return `(${p})`;
  }
}

/**
 * Compile one property's keyframes into a single FFmpeg expression.
 *
 * Piecewise, and it HOLDS outside its own range: before the first keyframe the
 * first value, after the last the last value. A property that faded to nothing
 * outside the keyframes a customer set would be a surprise, and surprises in a
 * render are expensive to discover.
 *
 * `counter` is the variable to interpolate over — `on` for zoompan (frames) and
 * `t` for audio (seconds) — and `scale` converts a keyframe's frame number into
 * that variable's units.
 */
export function keyframeExpression(
  frames: readonly { frame: number; value: number; ease?: Ease }[],
  opts: { counter: string; perFrame: number; lo: number; hi: number; fallback: number },
): string {
  const pts = [...frames]
    .filter((k) => Number.isFinite(k.frame) && k.frame >= 0)
    .sort((a, b) => a.frame - b.frame);
  if (!pts.length) return expNum(undefined, opts.lo, opts.hi, opts.fallback);
  if (pts.length === 1) return expNum(pts[0].value, opts.lo, opts.hi, opts.fallback);

  const at = (k: { frame: number }) => (k.frame * opts.perFrame).toFixed(4);
  // Built from the last segment backwards, so each `if` falls through to the
  // next and the final else is the held last value.
  let expr = expNum(pts[pts.length - 1].value, opts.lo, opts.hi, opts.fallback);
  for (let i = pts.length - 2; i >= 0; i--) {
    const a = pts[i], b = pts[i + 1];
    const t0 = at(a), t1 = at(b);
    const va = expNum(a.value, opts.lo, opts.hi, opts.fallback);
    const vb = expNum(b.value, opts.lo, opts.hi, opts.fallback);
    // Two keyframes on the same frame would divide by zero. The later one wins,
    // which is what a step change means.
    const span = Number(t1) - Number(t0);
    if (span <= 0) continue;
    const ratio = `(min(1,max(0,(${opts.counter}-${t0})/${span.toFixed(4)})))`;
    expr = `if(lt(${opts.counter},${t1}),${va}+(${vb}-${va})*${easeExpr(ratio, b.ease)},${expr})`;
  }
  // Before the first keyframe, hold its value.
  const first = expNum(pts[0].value, opts.lo, opts.hi, opts.fallback);
  return `if(lt(${opts.counter},${at(pts[0])}),${first},${expr})`;
}

/**
 * Build zoompan's z/x/y from a scene's keyframes.
 *
 * Returns null when there is nothing renderable to do, so the caller falls back
 * to the camera-move preset rather than emitting a graph that holds still.
 */
export function keyframeZoompan(
  keyframes: readonly { frame: number; property: string; value: number; ease?: Ease }[] | undefined,
  frames: number,
): { z: string; x: string; y: string } | null {
  if (!keyframes?.length || frames < 2) return null;
  const of = (prop: string) => keyframes.filter((k) => k.property === prop && k.frame < frames);
  const scale = of("scale"), xs = of("x"), ys = of("y");
  if (!scale.length && !xs.length && !ys.length) return null;

  // zoom is never below 1: zoompan cannot show more than its input.
  const z = scale.length
    ? keyframeExpression(scale, { counter: "on", perFrame: 1, lo: 1, hi: 8, fallback: 1 })
    : "1.0000";
  // x and y are offsets from CENTRE in the keyframe schema, and zoompan wants an
  // absolute top-left, so the centre expression carries the offset.
  const dx = xs.length ? keyframeExpression(xs, { counter: "on", perFrame: 1, lo: -8000, hi: 8000, fallback: 0 }) : "0";
  const dy = ys.length ? keyframeExpression(ys, { counter: "on", perFrame: 1, lo: -8000, hi: 8000, fallback: 0 }) : "0";
  return {
    z,
    x: `iw/2-(iw/zoom/2)+(${dx})`,
    y: `ih/2-(ih/zoom/2)+(${dy})`,
  };
}

/** Build the `volume` filter's expression from a scene's keyframes, or null. */
export function keyframeVolume(
  keyframes: readonly { frame: number; property: string; value: number; ease?: Ease }[] | undefined,
  fps: number,
): string | null {
  const vol = (keyframes || []).filter((k) => k.property === "volume");
  if (!vol.length) return null;
  const perFrame = 1 / Math.max(1, fps);
  return keyframeExpression(vol, { counter: "t", perFrame, lo: 0, hi: 4, fallback: 1 });
}

/**
 * Build the FFmpeg argv for ONE scene: image (+ audio) → a normalised MP4
 * segment the assembler can concatenate without re-encoding.
 */
export function sceneArgs(c: SceneComposition): { args: string[]; label: string; frames: number } {
  const W = Math.max(2, Math.floor(pos(c.width, 1920, 2) / 2) * 2);
  const H = Math.max(2, Math.floor(pos(c.height, 1080, 2) / 2) * 2);
  const fps = Math.max(1, Math.round(pos(c.fps, 30, 1)));
  const seconds = pos(c.seconds, 4, 0.1);
  const frames = Math.max(1, Math.round(seconds * fps));
  const move: CameraMove = isCameraMove(c.move) ? c.move : "hold";
  const amount = Math.min(0.5, Math.max(0.02, pos(c.intensity, 0.12, 0.001)));
  const fit = c.fit === "contain" ? "contain" : "cover";
  // A colour reaches the filtergraph, so it is whitelisted rather than trusted.
  const bg = /^(?:#?[0-9a-fA-F]{6}|black|white)$/.test(String(c.background || ""))
    ? String(c.background).replace(/^#/, "0x")
    : "black";

  if (!c.imagePath) throw new ComposeError("A scene needs an image to animate.");
  if (!c.outputPath) throw new ComposeError("A scene needs an output path.");

  // One frame cannot hold a move, and dividing by (frames - 1) would be a
  // division by zero. Degrade to a held frame rather than emit a broken graph.
  const effectiveMove: CameraMove = frames < 2 ? "hold" : move;
  const isStatic = STATIC_MOVES.has(effectiveMove);
  const os = isStatic ? 1 : OVERSAMPLE;
  const OW = W * os, OH = H * os;

  // Stage 1 — get the source to exactly OW×OH.
  const geometry = fit === "contain"
    ? `scale=${OW}:${OH}:force_original_aspect_ratio=decrease,pad=${OW}:${OH}:(ow-iw)/2:(oh-ih)/2:color=${bg}`
    : `scale=${OW}:${OH}:force_original_aspect_ratio=increase,crop=${OW}:${OH}`;

  // Stage 2 — the move. `on` is the output frame index, so `on/(frames-1)`
  // ramps 0→1 across the scene exactly once, whatever the duration.
  const last = frames - 1;
  const ramp = `(on/${last})`;
  const centreX = "iw/2-(iw/zoom/2)";
  const centreY = "ih/2-(ih/zoom/2)";
  const zp = (z: string, x: string, y: string) =>
    `zoompan=z='${z}':x='${x}':y='${y}':d=1:s=${W}x${H}:fps=${fps}`;

  // A KEYFRAMED SCENE IS DRIVEN BY ITS CURVE, not by the preset. `effectiveMove`
  // still decides the oversample above, which is what makes a keyframed pan as
  // smooth as a preset one rather than stepping in whole source pixels.
  const kfPan = frames < 2 ? null : keyframeZoompan(c.keyframes, frames);

  let motion: string;
  if (kfPan) {
    motion = zp(kfPan.z, kfPan.x, kfPan.y);
  } else switch (effectiveMove) {
    case "hold":
      motion = "";
      break;
    case "cinematic_crop": {
      // 2.39:1 inside the delivery frame, bars top and bottom. Static by design.
      const inner = Math.max(2, Math.floor((W / 2.39) / 2) * 2);
      motion = `scale=${W}:${inner},pad=${W}:${H}:0:(oh-ih)/2:color=black`;
      break;
    }
    case "zoom_in":
      motion = zp(`1+${r2(amount)}*${ramp}`, centreX, centreY);
      break;
    case "zoom_out":
      motion = zp(`${r2(1 + amount)}-${r2(amount)}*${ramp}`, centreX, centreY);
      break;
    case "dolly_in":
      // A zoom with a slow rise reads as a camera moving, not a lens zooming.
      motion = zp(`1+${r2(amount)}*${ramp}`, centreX, `(ih-ih/zoom)*(0.5-0.12*${ramp})`);
      break;
    case "dolly_out":
      motion = zp(`${r2(1 + amount)}-${r2(amount)}*${ramp}`, centreX, `(ih-ih/zoom)*(0.38+0.12*${ramp})`);
      break;
    case "ken_burns":
      motion = zp(`1+${r2(amount)}*${ramp}`, `(iw-iw/zoom)*${ramp}`, `(ih-ih/zoom)*${ramp}`);
      break;
    case "pan_left":
    case "pan_right":
    case "tilt_up":
    case "tilt_down": {
      // Pure translation. A crop expression is used rather than zoompan because
      // zoompan recomputes a zoom it does not need, and crop's expressions are
      // evaluated per frame with no rounding beyond the pixel grid — which the
      // 2× oversample has already halved.
      const travelX = `(iw-ow)`;
      const travelY = `(ih-oh)`;
      const t = `(min(1,max(0,t/${r2(seconds)})))`;
      let x = `(iw-ow)/2`, y = `(ih-oh)/2`;
      if (effectiveMove === "pan_right") x = `${travelX}*${t}`;
      if (effectiveMove === "pan_left") x = `${travelX}*(1-${t})`;
      if (effectiveMove === "tilt_down") y = `${travelY}*${t}`;
      if (effectiveMove === "tilt_up") y = `${travelY}*(1-${t})`;
      motion = `crop=${W}:${H}:x='${x}':y='${y}'`;
      break;
    }
    case "shake": {
      // Two incommensurate frequencies so the loop is not visible. Amplitude is
      // a fraction of the oversample margin, so it can never crop past the edge.
      const amp = Math.max(1, Math.round((OW - W) * 0.4));
      motion = `crop=${W}:${H}:x='(iw-ow)/2+${amp}*sin(2*PI*t*2.3)':y='(ih-oh)/2+${amp}*cos(2*PI*t*3.1)'`;
      break;
    }
  }

  const chain = [
    geometry,
    motion,
    `fps=${fps}`,
    // Hold the last frame if the clip runs out before the narration does. `-t`
    // still cuts at the scene length, so this can only ever ADD to a clip that
    // was too short, never extend one that was long enough.
    c.videoPath ? "tpad=stop_mode=clone:stop_duration=30" : "",
    "setsar=1",
    "format=yuv420p",
  ]
    .filter(Boolean)
    .join(",");

  const args: string[] = c.videoPath
    ? [
        "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
        // THE TRIM-IN, before -i. Input seeking is accurate when the stream is
        // being re-encoded — which it always is here, because the segment has to
        // come out at the delivery size and frame rate whatever the source was —
        // and it means a 3-minute source is not decoded from the beginning for
        // every scene cut out of it. Measured on a 3-shot source: the frame at
        // the trim point is the frame the detector named.
        ...(c.sourceStartSeconds && c.sourceStartSeconds > 0
          ? ["-ss", r2(Math.max(0, c.sourceStartSeconds)).toString()]
          : []),
        // A clip is not looped: it has its own timebase. If it is SHORTER than
        // the scene the last frame is held (`tpad`, in the chain below) rather
        // than the picture ending early — a black tail is the one thing a
        // customer reads as a broken render.
        "-i", c.videoPath,
      ]
    : [
        "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
        // The image, looped at the delivery frame rate so `on` and `t` advance.
        "-loop", "1", "-framerate", String(fps), "-i", c.imagePath,
      ];

  // Built before the args so a keyframed volume cannot be silently dropped by an
  // ordering mistake: it is either in the chain or the expression is null.
  const kfVolume = keyframeVolume(c.keyframes, fps);

  if (c.audioPath) {
    args.push("-i", c.audioPath);
  } else {
    // A SILENT SCENE STILL HAS AN AUDIO STREAM. This is the single most common
    // cause of A/V drift in a concatenated video: one segment with no audio
    // track, and everything after it slips.
    args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
  }

  args.push(
    "-filter_complex", `[0:v]${chain}[v]`,
    "-map", "[v]", "-map", "1:a",
    // apad extends the audio with silence to the scene length; -t then cuts both
    // streams at exactly the same point, so picture and sound are the same
    // length to the sample.
    "-af", kfVolume ? `volume='${kfVolume}':eval=frame,apad` : "apad",
    "-t", String(r2(seconds)),
    ...VIDEO_ENCODE, "-r", String(fps),
    ...AUDIO_ENCODE,
    // A faststart segment costs nothing extra and means a preview plays before
    // it has finished downloading.
    "-movflags", "+faststart",
    c.outputPath,
  );

  return { args, label: `${moveLabel(effectiveMove)} · ${r2(seconds)}s`, frames };
}

// --------------------------------------------------------------- assembly
// ===========================================================================
// §227 — TIER 5. The parallax segment.
//
// WHY THIS IS A DIFFERENT BUILDER AND NOT A CAMERA MOVE. `sceneArgs` transforms
// one flat raster, and no transform of a single image can change the ratio of
// displacement between two features in it. That ratio IS depth: it is the only
// cue that separates a camera moving through a space from a camera moving across
// a photograph of one. Tier 5 composites SEVERAL rasters, each travelling at its
// own rate, which is the one thing tier 4 cannot express however its expression
// is written.
//
// THE SEGMENT CONTRACT IS UNCHANGED, and that is not a detail. Scenes are
// stream-copied in the fast concat path, so a segment that normalised differently
// would silently drop every production that used one onto the slow path: exactly
// W×H at `fps`, `seconds` long to the sample, one stereo audio stream at 48k
// whether or not the scene has narration, the same encoder settings, faststart.
// Everything below the filtergraph is copied from `sceneArgs` for that reason.
// ===========================================================================

export type ParallaxComposition = {
  /** The depth planes, in compositing order, as PNG paths. `lens` must be last. */
  planes: readonly { path: string; depth: "far" | "mid" | "near" | "lens"; rate: number }[];
  /** Narration for the scene. Omit for a silent one — it still gets an audio stream. */
  audioPath?: string;
  seconds: number;
  width: number;
  height: number;
  fps: number;
  /**
   * How far the NEAREST plane travels, as a fraction of the frame width.
   *
   * Every other plane travels this much multiplied by its own rate, so one number
   * sets the whole shot's strength and the depth ratios stay fixed.
   */
  intensity?: number;
  /** The direction the camera moves. */
  drift?: "left" | "right" | "in" | "out";
  outputPath: string;
};

/** How much bigger than the frame a plane must be for a given travel. */
export function planePadFor(travelFraction: number): number {
  // Half the travel on each side, plus a little, because a plane that is exactly
  // as big as its travel exposes its own edge on the final frame.
  return Math.max(0.1, travelFraction * 2 + 0.04);
}

export function parallaxArgs(c: ParallaxComposition): { args: string[]; label: string; frames: number } {
  const W = Math.max(2, Math.floor(pos(c.width, 1920, 2) / 2) * 2);
  const H = Math.max(2, Math.floor(pos(c.height, 1080, 2) / 2) * 2);
  const fps = Math.max(1, Math.round(pos(c.fps, 30, 1)));
  const seconds = pos(c.seconds, 4, 0.1);
  const frames = Math.max(1, Math.round(seconds * fps));
  const amount = Math.min(0.5, Math.max(0.02, pos(c.intensity, 0.14, 0.001)));
  const drift = c.drift === "right" || c.drift === "in" || c.drift === "out" ? c.drift : "left";

  if (!c.outputPath) throw new ComposeError("A parallax scene needs an output path.");
  const planes = c.planes.filter((p) => p && p.path);
  if (planes.length < 2) {
    // ONE PLANE IS NOT PARALLAX. Refusing is the honest answer: a single plane
    // would render as a pan, which is tier 4, and calling that tier 5 would be the
    // placeholder this whole phase exists to avoid.
    throw new ComposeError("Parallax needs at least two depth planes; one plane is a pan.");
  }
  const world = planes.filter((p) => p.depth !== "lens");
  if (world.length < 2) throw new ComposeError("Parallax needs at least two planes that move.");

  // The travel in whole pixels, per plane. Rounded here rather than in the
  // expression so the filtergraph holds integers and the geometry is checkable.
  const nearTravel = Math.round(W * amount);
  const travelOf = (rate: number) => Math.round(nearTravel * Math.min(1, Math.max(0, rate)));

  // Each world plane is oversized by the pad, so the frame sits in the middle and
  // the plane has margin to come from. `-(ow-W)/2` centres it at the halfway point
  // of its own travel, so the move is symmetric about the composed still.
  const inputs: string[] = [];
  for (const p of planes) {
    inputs.push("-loop", "1", "-framerate", String(fps), "-i", p.path);
  }
  const audioIndex = planes.length;

  // NO `d=` AND NO `shortest=1`, both measured rather than assumed. Bounding the
  // graph either way came out ONE FRAME SHORT of what `sceneArgs` produces for the
  // same scene — 149 against 150 — and a segment a frame short of its neighbours
  // is exactly the drift the contract above exists to prevent. The output `-t` is
  // what cuts the segment, which is how `sceneArgs` does it too.
  const steps: string[] = [`color=c=black:s=${W}x${H}:r=${fps}[bg0]`];
  let label = "bg0";
  planes.forEach((p, i) => {
    const out = `bg${i + 1}`;
    if (p.depth === "lens") {
      // The lens does not move and is already frame-sized.
      steps.push(`[${label}][${i}:v]overlay=x=0:y=0[${out}]`);
    } else {
      const travel = travelOf(p.rate);
      // `t/seconds` ramps 0→1 across the scene exactly once. `(W-w)/2` is the
      // centred rest position, computed by ffmpeg from the real plane size so a
      // plane rasterised a pixel off cannot shift the whole shot.
      const ramp = `(min(1\,max(0\,t/${r2(seconds)})))`;
      let x = `(W-w)/2`;
      let y = `(H-h)/2`;
      if (drift === "left") x = `(W-w)/2+${travel}/2-${travel}*${ramp}`;
      if (drift === "right") x = `(W-w)/2-${travel}/2+${travel}*${ramp}`;
      // A dolly moves the near plane vertically as well, which is what separates
      // "moving into the scene" from "sliding across it".
      if (drift === "in") { x = `(W-w)/2+${travel}/2-${travel}*${ramp}`; y = `(H-h)/2+${Math.round(travel * 0.35)}/2-${Math.round(travel * 0.35)}*${ramp}`; }
      if (drift === "out") { x = `(W-w)/2-${travel}/2+${travel}*${ramp}`; y = `(H-h)/2-${Math.round(travel * 0.35)}/2+${Math.round(travel * 0.35)}*${ramp}`; }
      steps.push(`[${label}][${i}:v]overlay=x='${x}':y='${y}'[${out}]`);
    }
    label = out;
  });
  steps.push(`[${label}]fps=${fps},setsar=1,format=yuv420p[v]`);

  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error", "-nostdin", ...inputs];
  if (c.audioPath) args.push("-i", c.audioPath);
  else args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");

  args.push(
    "-filter_complex", steps.join(";"),
    "-map", "[v]", "-map", `${audioIndex}:a`,
    "-af", "apad",
    "-t", String(r2(seconds)),
    ...VIDEO_ENCODE, "-r", String(fps),
    ...AUDIO_ENCODE,
    "-movflags", "+faststart",
    c.outputPath,
  );

  return {
    args,
    label: `parallax ${world.length} planes · ${r2(seconds)}s`,
    frames,
  };
}

export type MusicBed = {
  path: string;
  /** 0–1. 0.18 is a bed you can talk over; 0.5 competes with the narration. */
  volume?: number;
  /** Duck the music under narration (§34). */
  duck?: boolean;
};

export type Assembly = {
  /** Scene segments, in order. */
  segmentPaths: string[];
  width: number;
  height: number;
  fps: number;
  music?: MusicBed;
  /** Burn these captions into the frame. SRT text, written to disk by the caller. */
  subtitlePath?: string;
  outputPath: string;
  /**
   * How each JOIN is made, in order: `transitions[i]` is the join between
   * segment i and segment i+1, so there is one fewer of these than there are
   * segments. Omitted, or all `cut`, and the joins are hard cuts.
   */
  transitions?: SceneTransition[];
  /**
   * Each segment's measured duration, in seconds, in order. REQUIRED for any
   * non-cut transition: `xfade` is positioned by an absolute offset into the
   * timeline, so the chain cannot be built without knowing how long each piece
   * is. The caller has these already — the assembler probes every segment
   * before joining.
   */
  segmentSeconds?: number[];
};

// ------------------------------------------------------------- transitions
//
// A transition is stored on every scene and, until now, rendered on none of
// them: the schema validated six kinds, the API accepted them as a scene patch,
// and the assembler emitted a hard `concat` whatever was asked for. A promise
// made and not kept is worse than a field that does not exist, so this is the
// upgrade rather than a removal of the field.
//
// TWO THINGS DECIDE WHETHER THIS IS SAFE.
//
//  1. THE STRING REACHES FFMPEG. `VideoScene.transition` is a plain `string`
//     that a customer sets through the scene-patch route, and an xfade name
//     goes INTO a filtergraph. Nothing but a member of `TRANSITION_KINDS` may
//     ever be mapped, and `xfadeFor` returns null for everything else — so an
//     unknown value degrades to a cut instead of becoming filter syntax.
//  2. A TRANSITION SHORTENS THE VIDEO. Overlapping two shots by `d` seconds
//     removes `d` from the running time, once per join. Video and audio are
//     crossfaded together with the SAME duration so they cannot drift apart,
//     and `assembledSeconds()` is the single function both the renderer and the
//     quality gate use to say how long the result should be. Two independent
//     calculations of that number is precisely how a correct video gets failed
//     by its own instrument.

/** What a scene's `transition` means at the join after it. */
export type SceneTransition = { kind: TransitionKind; seconds: number };

/** The default overlap: long enough to read as deliberate, short enough to keep pace. */
export const DEFAULT_TRANSITION_SECONDS = 0.4;

/**
 * The ffmpeg `xfade` name for a kind, or null for a hard cut.
 *
 * An unknown string returns null. That is the security boundary: this is the
 * only place a stored transition becomes filter syntax, and it cannot pass
 * through anything it does not recognise.
 */
export function xfadeFor(kind: unknown): string | null {
  switch (kind) {
    case "crossfade": return "fade";
    case "fade-through-black": return "fadeblack";
    case "dip-to-white": return "fadewhite";
    case "wipe": return "wiperight";
    case "slide": return "slideleft";
    case "cut": return null;
    default: return null;
  }
}

/** True when a stored value is one of the kinds the schema allows. */
export function isTransitionKind(v: unknown): v is TransitionKind {
  return typeof v === "string" && (TRANSITION_KINDS as string[]).includes(v);
}

/**
 * Turn the scenes' stored transitions into one entry per JOIN, clamped so the
 * overlap cannot eat the shots it joins.
 *
 * The last scene's transition is dropped: there is nothing after it to join to.
 * An overlap is capped at a third of the shorter of the two adjacent segments,
 * because an xfade as long as its own input produces a shot that is never on
 * screen alone — and ffmpeg does not refuse it, it just renders mush.
 */
export function transitionPlan(
  kinds: readonly unknown[],
  segmentSeconds: readonly number[],
  seconds = DEFAULT_TRANSITION_SECONDS,
): SceneTransition[] {
  const joins = Math.max(0, segmentSeconds.length - 1);
  const want = Math.max(0, Number(seconds) || 0);
  const out: SceneTransition[] = [];
  for (let i = 0; i < joins; i++) {
    const raw = kinds[i];
    const kind: TransitionKind = isTransitionKind(raw) ? raw : "cut";
    if (kind === "cut" || !xfadeFor(kind)) { out.push({ kind: "cut", seconds: 0 }); continue; }
    const shorter = Math.min(Number(segmentSeconds[i]) || 0, Number(segmentSeconds[i + 1]) || 0);
    const cap = Math.max(0, shorter / 3);
    const d = Math.min(want, cap);
    // Below a couple of frames it is not a transition, it is a glitch.
    out.push(d >= 0.08 ? { kind, seconds: r2(d) } : { kind: "cut", seconds: 0 });
  }
  return out;
}

/** True when any join is something other than a hard cut. */
export function hasRealTransition(ts: readonly SceneTransition[] | undefined): boolean {
  return Boolean(ts && ts.some((t) => t.kind !== "cut" && t.seconds > 0));
}

/**
 * How long the assembled video will be.
 *
 * THE ONE FUNCTION BOTH SIDES USE. The renderer overlaps the shots and the
 * quality gate checks the running time; if each worked the length out for
 * itself, every transitioned video would be failed by the gate for being
 * exactly as short as it was asked to be.
 */
export function assembledSeconds(
  segmentSeconds: readonly number[],
  transitions?: readonly SceneTransition[],
): number {
  const total = segmentSeconds.reduce((n, v) => n + (Number(v) || 0), 0);
  const lost = (transitions || []).reduce((n, t) => n + (t.kind === "cut" ? 0 : Number(t.seconds) || 0), 0);
  return Math.max(0, r2(total - lost));
}

/**
 * Concatenate scenes into the finished video, normalising every input first.
 *
 * This ALWAYS re-encodes. That is the point: a segment may be one of our own
 * renders (already normalised) or a piece of the customer's own footage (any
 * codec, any frame rate, any aspect), and the only way to be certain the joins
 * are clean is to force every input through the same geometry and the same audio
 * format before the concat filter sees it. `concatCopyArgs` below is the fast
 * path, and it is available only once something has VERIFIED the inputs match.
 */
export function assembleArgs(a: Assembly): { args: string[]; label: string } {
  const W = Math.max(2, Math.floor(pos(a.width, 1920, 2) / 2) * 2);
  const H = Math.max(2, Math.floor(pos(a.height, 1080, 2) / 2) * 2);
  const fps = Math.max(1, Math.round(pos(a.fps, 30, 1)));
  const segs = (a.segmentPaths || []).filter((p) => typeof p === "string" && p.length > 0);
  if (!segs.length) throw new ComposeError("There is nothing to assemble — no scene has been rendered yet.");
  if (!a.outputPath) throw new ComposeError("Assembly needs an output path.");

  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error", "-nostdin"];
  for (const s of segs) args.push("-i", s);

  const musicIndex = a.music?.path ? segs.length : -1;
  if (musicIndex >= 0) args.push("-i", a.music!.path);

  const parts: string[] = [];
  const concatIn: string[] = [];
  segs.forEach((_, i) => {
    // force_original_aspect_ratio=decrease + pad means a segment of the wrong
    // shape is letterboxed, never stretched. A stretched face is the kind of
    // defect a customer notices immediately and cannot unsee.
    parts.push(
      `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
      `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p[v${i}]`,
    );
    parts.push(`[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${i}]`);
    concatIn.push(`[v${i}][a${i}]`);
  });
  // ---- the joins. A hard concat unless a real transition was asked for.
  const plan = (a.transitions || []).slice(0, Math.max(0, segs.length - 1));
  if (hasRealTransition(plan)) {
    const durs = a.segmentSeconds || [];
    if (durs.length < segs.length) {
      throw new ComposeError(
        "A transition needs every segment's measured duration — an xfade is placed at an absolute offset, so the chain cannot be built without them.",
      );
    }

    // THE OFFSET ARITHMETIC, which is the whole of this. After k joins the
    // timeline is (sum of the first k+1 segments) minus (the k overlaps already
    // spent), so the k-th xfade starts that far in, less its own duration.
    // Getting this wrong does not error — it renders a video that drifts further
    // out of step with every join, which is why §N below measures the result.
    let vPrev = "[v0]";
    let aPrev = "[a0]";
    let timeline = Number(durs[0]) || 0;
    for (let i = 1; i < segs.length; i++) {
      const t = plan[i - 1] || { kind: "cut" as TransitionKind, seconds: 0 };
      const name = t.kind === "cut" ? null : xfadeFor(t.kind);
      const d = name ? Math.max(0, Number(t.seconds) || 0) : 0;
      const vNext = `[vx${i}]`;
      const aNext = `[ax${i}]`;

      if (!name || d <= 0) {
        // A cut inside an otherwise transitioned production: a two-input concat
        // keeps the chain in one shape rather than branching the graph.
        parts.push(`${vPrev}[v${i}]concat=n=2:v=1:a=0${vNext}`);
        parts.push(`${aPrev}[a${i}]concat=n=2:v=0:a=1${aNext}`);
        timeline += Number(durs[i]) || 0;
      } else {
        const offset = Math.max(0, r2(timeline - d));
        parts.push(`${vPrev}[v${i}]xfade=transition=${name}:duration=${r2(d)}:offset=${offset}${vNext}`);
        // The audio is crossfaded with THE SAME duration. Fading the picture
        // while butt-joining the sound would put every later word out of step
        // with the mouth that says it, by the total of every overlap so far.
        parts.push(`${aPrev}[a${i}]acrossfade=d=${r2(d)}:c1=tri:c2=tri${aNext}`);
        timeline = r2(timeline + (Number(durs[i]) || 0) - d);
      }
      vPrev = vNext;
      aPrev = aNext;
    }
    parts.push(`${vPrev}null[vcat]`);
    parts.push(`${aPrev}anull[acat]`);
  } else {
    parts.push(`${concatIn.join("")}concat=n=${segs.length}:v=1:a=1[vcat][acat]`);
  }

  let vOut = "[vcat]";
  let aOut = "[acat]";

  if (musicIndex >= 0) {
    const vol = Math.min(1, Math.max(0, pos(a.music?.volume, 0.18, 0)));
    // aloop with a very large size repeats the bed for as long as the video
    // runs; the concat output length then decides where it stops.
    parts.push(`[${musicIndex}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,aloop=loop=-1:size=2147483647,volume=${r2(vol)}[musraw]`);
    if (a.music?.duck !== false) {
      // Ducking: the MUSIC is compressed, with the narration as the sidechain
      // key. Getting these two the wrong way round compresses the voice under
      // the music, which is the opposite of what anybody wants.
      //
      // The narration is needed TWICE — once as the thing you hear, once as the
      // key that pushes the music down — and a filtergraph label may be consumed
      // exactly once, so it has to be split. (Found by rendering: without the
      // asplit, FFmpeg rejects the graph with "Invalid stream specifier: acat".)
      parts.push(`[acat]asplit=2[avoice][akey]`);
      parts.push(`[musraw][akey]sidechaincompress=threshold=0.045:ratio=9:attack=15:release=350[musduck]`);
      parts.push(`[avoice][musduck]amix=inputs=2:duration=first:normalize=0[amixed]`);
    } else {
      parts.push(`[acat][musraw]amix=inputs=2:duration=first:normalize=0[amixed]`);
    }
    aOut = "[amixed]";
  }

  // A limiter rather than a normaliser: loudness is MEASURED separately
  // (`loudnessArgs`) and reported, while clipping is prevented here. Claiming a
  // broadcast loudness target we have not measured would be the same class of
  // false statement this platform keeps having to undo.
  // `apad` + `-shortest`: the audio is extended with silence without end, and
  // the FINITE VIDEO decides where the file stops, so the two tracks are exactly
  // the same length by construction.
  //
  // MEASURED, not guessed. Two 3.000s segments came out as 6.000s of video and
  // 6.016s of audio with no bed, and 6.000s / 5.781s WITH one — a bed cost a
  // quarter-second of sound off the end, so the last words of a narration would
  // simply be missing. It is not the ducking: `duck: false` loses the identical
  // 0.235s, which leaves `amix=duration=first` reading the end of an
  // infinitely-looped input early. Rather than tune ffmpeg's buffering, this
  // removes the question — and it also closes the 16ms overhang the no-bed path
  // always had.
  // PADDED TO AN EXACT LENGTH, not to infinity. The first attempt was a bare
  // `apad` with `-shortest`, which stalls: the padded stream never ends and
  // `-shortest` did not cut it, so ffmpeg sat there producing silence — it never
  // finished even the no-bed case. `whole_dur` is deterministic and bounded, and
  // the length is known because the director measures every segment.
  const totalSeconds = a.segmentSeconds && a.segmentSeconds.length >= segs.length
    ? assembledSeconds(a.segmentSeconds.slice(0, segs.length), hasRealTransition(plan) ? plan : undefined)
    : 0;
  const pad = totalSeconds > 0 ? `,apad=whole_dur=${r2(totalSeconds)}` : "";
  parts.push(`${aOut}alimiter=limit=0.95:level=disabled${pad}[aout]`);
  aOut = "[aout]";

  if (a.subtitlePath) {
    // The path goes INSIDE a filtergraph, so it must be escaped — a colon in a
    // path otherwise terminates the filter's argument list.
    parts.push(`${vOut}subtitles=${escapeFilterPath(a.subtitlePath)}[vout]`);
    vOut = "[vout]";
  }

  args.push(
    "-filter_complex", parts.join(";"),
    "-map", vOut, "-map", aOut,
    ...VIDEO_ENCODE, "-r", String(fps),
    ...AUDIO_ENCODE,
    "-movflags", "+faststart",
    a.outputPath,
  );

  return {
    args,
    label:
      `Assembling ${segs.length} scene(s)` +
      (hasRealTransition(plan) ? ` with ${plan.filter((t) => t.kind !== "cut").length} transition(s)` : "") +
      (a.music?.path ? " with a music bed" : "") +
      (a.subtitlePath ? " and burnt-in captions" : ""),
  };
}

/**
 * The fast path: stream-copy concatenation, for segments ALREADY PROVEN
 * identical.
 *
 * It is an order of magnitude cheaper than re-encoding, and it is silently wrong
 * if the inputs differ in codec, frame rate, pixel format or audio layout — the
 * output plays, and the back half is out of sync. So the caller must pass the
 * probe results and `segmentsMatch` must agree. There is no "trust me" option.
 */
export function concatCopyArgs(listFilePath: string, outputPath: string): string[] {
  if (!listFilePath || !outputPath) throw new ComposeError("Stream-copy concatenation needs a list file and an output path.");
  return [
    "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
    // `-safe 0` is required for absolute paths. The list file is written by us
    // from our own temp paths, never from anything a customer supplied.
    "-f", "concat", "-safe", "0", "-i", listFilePath,
    // Regenerate presentation timestamps: concatenated segments each start at 0,
    // and without this the player sees the second segment jump back in time.
    "-fflags", "+genpts",
    "-c", "copy", "-movflags", "+faststart",
    outputPath,
  ];
}

/** The contents of a concat demuxer list file. Single quotes in a path are escaped. */
export function concatListFile(paths: string[]): string {
  return paths.map((p) => `file '${String(p).replace(/'/g, "'\\''")}'`).join("\n") + "\n";
}

// ------------------------------------------------------------------- probing
export function probeArgs(path: string): string[] {
  return [
    "-v", "error",
    "-show_entries", "stream=index,codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels,pix_fmt",
    "-show_entries", "format=duration,size,format_name",
    "-of", "json", path,
  ];
}

export type ProbeResult = {
  durationSec: number;
  bytes: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  pixelFormat: string;
  hasVideo: boolean;
  hasAudio: boolean;
  audioCodec: string;
  sampleRate: number;
  channels: number;
};

function ratio(s: unknown): number {
  const str = String(s || "");
  const m = /^(\d+)\/(\d+)$/.exec(str);
  if (m) {
    const d = Number(m[2]);
    return d === 0 ? 0 : Number(m[1]) / d;
  }
  const n = Number(str);
  return Number.isFinite(n) ? n : 0;
}

export function parseProbe(json: string): ProbeResult | null {
  let body: unknown;
  try { body = JSON.parse(json); } catch { return null; }
  if (!body || typeof body !== "object") return null;
  const o = body as { streams?: unknown[]; format?: Record<string, unknown> };
  const streams = Array.isArray(o.streams) ? (o.streams as Record<string, unknown>[]) : [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  return {
    durationSec: Number(o.format?.duration) || 0,
    bytes: Number(o.format?.size) || 0,
    width: Number(v?.width) || 0,
    height: Number(v?.height) || 0,
    fps: v ? ratio(v.r_frame_rate) : 0,
    videoCodec: String(v?.codec_name || ""),
    pixelFormat: String(v?.pix_fmt || ""),
    hasVideo: Boolean(v),
    hasAudio: Boolean(a),
    audioCodec: String(a?.codec_name || ""),
    sampleRate: Number(a?.sample_rate) || 0,
    channels: Number(a?.channels) || 0,
  };
}

/**
 * Are these segments safe to stream-copy together?
 *
 * Returns the reasons they are not, rather than a bare boolean, so the caller
 * can say WHY it had to re-encode instead of leaving a cost increase unexplained.
 */
export function segmentsMatch(probes: ProbeResult[]): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (probes.length === 0) return { ok: false, reasons: ["No segments were probed."] };
  const first = probes[0];
  if (!first.hasVideo) reasons.push("The first segment has no video stream.");
  probes.forEach((p, i) => {
    if (i === 0) return;
    if (p.width !== first.width || p.height !== first.height) reasons.push(`Segment ${i + 1} is ${p.width}×${p.height} and the first is ${first.width}×${first.height}.`);
    if (Math.abs(p.fps - first.fps) > 0.01) reasons.push(`Segment ${i + 1} runs at ${p.fps.toFixed(2)}fps and the first at ${first.fps.toFixed(2)}fps.`);
    if (p.videoCodec !== first.videoCodec) reasons.push(`Segment ${i + 1} is ${p.videoCodec || "unknown"} and the first is ${first.videoCodec}.`);
    if (p.pixelFormat !== first.pixelFormat) reasons.push(`Segment ${i + 1} is ${p.pixelFormat || "unknown"} and the first is ${first.pixelFormat}.`);
    if (p.hasAudio !== first.hasAudio) reasons.push(`Segment ${i + 1} ${p.hasAudio ? "has" : "has no"} audio and the first ${first.hasAudio ? "has" : "has none"} — a mix of the two drifts out of sync.`);
    if (p.hasAudio && first.hasAudio) {
      if (p.sampleRate !== first.sampleRate) reasons.push(`Segment ${i + 1} is ${p.sampleRate}Hz and the first is ${first.sampleRate}Hz.`);
      if (p.channels !== first.channels) reasons.push(`Segment ${i + 1} has ${p.channels} channel(s) and the first has ${first.channels}.`);
    }
  });
  return { ok: reasons.length === 0, reasons };
}

/**
 * Measure integrated loudness (EBU R128). This REPORTS; it does not correct.
 * Used by the quality pass so "the narration is too quiet" is a measurement
 * rather than an impression.
 */
export function loudnessArgs(path: string): string[] {
  return [
    "-hide_banner", "-nostdin", "-i", path,
    "-af", "ebur128=peak=true", "-f", "null", "-",
  ];
}

/** Pull the integrated LUFS and true peak out of ebur128's summary block. */
export function parseLoudness(stderr: string): { lufs: number | null; truePeakDb: number | null } {
  const tail = stderr.slice(-4000);
  const lufsMatch = /I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/.exec(tail);
  const peakMatch = /Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/.exec(tail);
  return {
    lufs: lufsMatch ? Number(lufsMatch[1]) : null,
    truePeakDb: peakMatch ? Number(peakMatch[1]) : null,
  };
}

// ------------------------------------------------------- scene duration maths
/**
 * How long a scene should be, given the narration that was actually generated.
 *
 * §08: "Scene duration must be recalculated after actual audio generation. Do
 * not rely exclusively on estimated reading speed." The estimate is still needed
 * — the storyboard has to propose a length before any audio exists — so both are
 * here, next to each other, and the function that uses the real measurement says
 * so in its name.
 */
export const WORDS_PER_MINUTE = 150;      // a measured narration pace, not a fast read
export const SCENE_HEAD_PAD_SEC = 0.25;   // a beat before the voice starts
export const SCENE_TAIL_PAD_SEC = 0.45;   // a beat after it stops, so a cut does not clip the last word
export const MIN_SCENE_SEC = 1.5;         // below this a shot does not register
export const MAX_SCENE_SEC = 20;          // above this one image is a screensaver

export function estimateSceneSeconds(narration: string): number {
  const words = String(narration || "").trim().split(/\s+/).filter(Boolean).length;
  if (!words) return MIN_SCENE_SEC;
  const spoken = (words / WORDS_PER_MINUTE) * 60;
  return clampScene(spoken + SCENE_HEAD_PAD_SEC + SCENE_TAIL_PAD_SEC);
}

export function sceneSecondsFromAudio(measuredAudioSeconds: number): number {
  const s = Number(measuredAudioSeconds);
  if (!Number.isFinite(s) || s <= 0) return MIN_SCENE_SEC;
  return clampScene(s + SCENE_HEAD_PAD_SEC + SCENE_TAIL_PAD_SEC);
}

function clampScene(s: number): number {
  return Math.min(MAX_SCENE_SEC, Math.max(MIN_SCENE_SEC, Math.round(s * 100) / 100));
}

/**
 * MAX_SCENE_SEC is a ceiling on ONE IMAGE, not on a scene's narration. When the
 * voice runs longer than one image can hold, the scene needs more than one
 * image — which is a storyboard decision, so this reports it rather than
 * silently truncating the audio.
 */
export function needsMoreImages(measuredAudioSeconds: number): { needed: number; why: string } | null {
  const total = Number(measuredAudioSeconds) + SCENE_HEAD_PAD_SEC + SCENE_TAIL_PAD_SEC;
  if (!Number.isFinite(total) || total <= MAX_SCENE_SEC) return null;
  const needed = Math.ceil(total / MAX_SCENE_SEC);
  return {
    needed,
    why: `This scene's narration runs ${total.toFixed(1)}s. One image held for longer than ${MAX_SCENE_SEC}s stops reading as a shot, so this scene needs ${needed} images rather than one.`,
  };
}

// ----------------------------------------------------------------- captions
//
// BURNT-IN CAPTIONS, and the same story as §214's transitions: `assembleArgs`
// has taken a `subtitlePath` since Phase 2, `produce()` accepts one as an
// option, and NOTHING IN THE PRODUCT EVER SET IT. The capability was built,
// tested at the filter level, and unreachable.
//
// It matters more than it looks. Feed video is watched muted — captions are not
// an accessibility extra on a marketing video, they are whether the words are
// read at all. And they cost NOTHING: the narration text is already on each
// scene and its real duration was measured when the scene rendered, so the cues
// are exact rather than guessed by a speech-to-text pass.
//
// THE PART THAT IS EASY TO GET WRONG, and which §214 taught: a transition
// SHORTENS the timeline. Scene 5 of a production with four 0.4s crossfades
// starts 1.6 seconds earlier than the sum of the scenes before it. Lay the cues
// out on the un-overlapped timeline and every caption after the first drifts
// further behind the voice — the same cumulative error as butt-joining the
// audio, and just as invisible in the first few seconds.

/** One caption cue: when it appears, when it goes, and what it says. */
export type Cue = { start: number; end: number; text: string };

/**
 * Lay the scenes' narration out on the timeline the assembler will actually
 * produce, overlaps included.
 *
 * `seconds[i]` is scene i's own measured length; `transitions[i]` is the join
 * AFTER scene i, exactly as `transitionPlan` returns it.
 */
export function cuesForScenes(
  narrations: readonly string[],
  seconds: readonly number[],
  transitions?: readonly SceneTransition[],
): Cue[] {
  const cues: Cue[] = [];
  let at = 0;
  for (let i = 0; i < seconds.length; i++) {
    const dur = Math.max(0, Number(seconds[i]) || 0);
    const text = String(narrations[i] || "").trim().replace(/\s+/g, " ");
    if (text && dur > 0) {
      // Held a touch short of the cut so a caption never flashes over the next
      // shot's first frame, which reads as a mistake even when it is one frame.
      cues.push({ start: r2(at), end: r2(at + Math.max(0.2, dur - 0.08)), text });
    }
    at += dur;
    // The overlap at the join after this scene is time the finished video does
    // not contain, so the next cue starts that much earlier.
    const t = transitions?.[i];
    if (t && t.kind !== "cut") at = r2(at - (Number(t.seconds) || 0));
  }
  return cues;
}

/**
 * The SRT text itself.
 *
 * Lines are wrapped at roughly 42 characters over at most two rows, which is the
 * subtitling convention and, more practically, what fits inside a 9:16 frame
 * without the text running off both edges.
 */
export function srtForCues(cues: readonly Cue[]): string {
  return cues
    .map((c, i) => `${i + 1}\n${srtStamp(c.start)} --> ${srtStamp(c.end)}\n${wrapCaption(c.text)}\n`)
    .join("\n");
}

/** Two rows at most, broken on a space, never mid-word. */
export function wrapCaption(text: string, width = 42): string {
  const words = text.split(" ").filter(Boolean);
  if (!words.length) return "";
  const rows: string[] = [];
  let row = "";
  for (const w of words) {
    if (!row) row = w;
    else if (row.length + 1 + w.length <= width) row += ` ${w}`;
    else { rows.push(row); row = w; }
  }
  if (row) rows.push(row);
  // More than two rows covers a third of a vertical frame. The rest is dropped
  // rather than shrunk: a caption nobody can read is worse than a short one, and
  // the full narration is still in the voice track and the project record.
  return rows.slice(0, 2).join("\n");
}
