// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// THE SCENE FRAME — a picture to put a camera move on, at the video's real size.
//
// WHY NOT `image-gateway.ts`. It is the right module for an AD CREATIVE and the
// wrong one for a film frame, and the difference is not cosmetic: every size it
// can produce comes from `FORMAT_DIMENSIONS`, a table of STILL platform formats
// (1080×1080, 1200×628, a 1080×1920 story). A 2520×1080 scene at 21:9, or a
// 3840×2160 one, is not in it and cannot be — and a frame that is not exactly the
// timeline's size gets scaled by the renderer, which is how a production ends up
// soft. It also composes the furniture of an advert — headline, CTA pill, logo
// badge — which is precisely what a narrative scene must NOT have burnt into it,
// because the caption track puts text on afterwards and a logo belongs in the
// outro, not in shot three.
//
// So this is a different concept, not a second copy of one: a background at the
// exact frame size, with nothing on it that the timeline has not asked for. The
// technique is the same proven one — compose with sharp, never ask a model to
// draw lettering — and that is deliberate reuse of what works.
//
// KEYLESS BY DESIGN. Phase 2 of the studio is the zero-premium path: a complete
// video with no provider key of any kind. Everything below runs on sharp, which
// is already a dependency and already rasterises SVG in this build (verified).
// `backgroundFrom` is the seam a generated background plugs into in Phase 3; it
// is a parameter rather than a branch so adding it does not touch this file.

import sharp from "sharp";

export type FramePalette = {
  /** The brand's primary colour. Everything else is derived from it. */
  primary: string;
  secondary?: string;
  accent?: string;
  /** Dark or light ground. A film frame is usually dark. */
  mood?: "dark" | "light";
};

export type SceneFrameRequest = {
  width: number;
  height: number;
  palette: FramePalette;
  /**
   * A number that makes this frame different from its neighbours.
   *
   * DETERMINISTIC, not random: the same scene must rasterise to the same picture
   * every time, or a re-render of scene 4 silently changes scene 4 and the
   * customer's approved cut is no longer what ships.
   */
  seed: number;
  /** The visual idea, used only to pick a composition — never drawn as text. */
  composition?: SceneComposition;
  /**
   * A ready-made background (a generated or uploaded image) to use instead of the
   * procedural one. Phase 3's seam. Resized to cover, never stretched.
   */
  backgroundFrom?: Buffer;
};

export const SCENE_COMPOSITIONS = [
  "wide", "close", "horizon", "vignette", "radial", "diagonal", "layered", "spotlight",
] as const;
export type SceneComposition = typeof SCENE_COMPOSITIONS[number];

const HEX = /^#?([0-9a-fA-F]{6})$/;

/** Normalise a colour, or fall back. Never interpolates an unchecked string. */
function hex(v: string | undefined, fallback: string): string {
  const m = HEX.exec(String(v || ""));
  return m ? `#${m[1].toLowerCase()}` : fallback;
}

function rgb(h: string): { r: number; g: number; b: number } {
  const m = HEX.exec(h) || HEX.exec("#1e293b");
  const n = parseInt((m as RegExpExecArray)[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** Move a colour towards black or white by a fraction. */
function shift(h: string, amount: number): string {
  const { r, g, b } = rgb(h);
  const t = amount < 0 ? 0 : 255;
  const k = Math.abs(amount);
  const mix = (c: number) => Math.round(c + (t - c) * k);
  return `#${[mix(r), mix(g), mix(b)].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

/** Deterministic pseudo-random in [0,1) from an integer. No Math.random here. */
function rand(seed: number, salt: number): number {
  let x = Math.imul(seed + 1, 0x9e3779b1) ^ Math.imul(salt + 1, 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 15), 0x2545f491);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

export function compositionForSeed(seed: number): SceneComposition {
  return SCENE_COMPOSITIONS[Math.floor(rand(seed, 7) * SCENE_COMPOSITIONS.length)];
}

/**
 * The procedural background, as an SVG string.
 *
 * Exported so a test can assert what was generated without rasterising, and so
 * the composition can be inspected. Every value in it is a number this function
 * computed or a colour that passed `hex()` — no caller text reaches the markup,
 * which is what keeps a scene description from becoming injected SVG.
 */
/**
 * Every value the artwork is made of, computed once.
 *
 * §227 extracted this so the depth planes are cut from THE SAME artwork the flat
 * frame is made of rather than from a second generator that would drift from it.
 * `sceneBackgroundSvg` assembles exactly what it always did — a fixture of 48
 * composition/seed/mood combinations proves the output is byte-identical.
 */
function frameParts(req: SceneFrameRequest) {
  const w = Math.max(16, Math.round(req.width));
  const h = Math.max(16, Math.round(req.height));
  const dark = req.palette.mood !== "light";
  const primary = hex(req.palette.primary, dark ? "#1e293b" : "#e2e8f0");
  const secondary = hex(req.palette.secondary, shift(primary, dark ? -0.45 : 0.4));
  const accent = hex(req.palette.accent, shift(primary, dark ? 0.35 : -0.3));
  const ground = dark ? shift(primary, -0.6) : shift(primary, 0.65);
  const comp = req.composition || compositionForSeed(req.seed);

  // Two soft light sources, placed deterministically from the seed. This is what
  // stops forty scenes of one production looking like forty copies of one slide.
  const l1x = Math.round((0.15 + rand(req.seed, 1) * 0.7) * w);
  const l1y = Math.round((0.12 + rand(req.seed, 2) * 0.5) * h);
  const l2x = Math.round((0.1 + rand(req.seed, 3) * 0.8) * w);
  const l2y = Math.round((0.45 + rand(req.seed, 4) * 0.45) * h);
  const r1 = Math.round(Math.max(w, h) * (0.35 + rand(req.seed, 5) * 0.3));
  const r2v = Math.round(Math.max(w, h) * (0.25 + rand(req.seed, 6) * 0.25));
  const angle = Math.round(rand(req.seed, 8) * 60 - 30);

  const grain = Array.from({ length: 26 }, (_, i) => {
    const cx = Math.round(rand(req.seed, 20 + i) * w);
    const cy = Math.round(rand(req.seed, 60 + i) * h);
    const rr = Math.round((0.004 + rand(req.seed, 100 + i) * 0.03) * Math.max(w, h));
    const op = (0.02 + rand(req.seed, 140 + i) * 0.07).toFixed(3);
    return `<circle cx="${cx}" cy="${cy}" r="${rr}" fill="${accent}" opacity="${op}"/>`;
  }).join("");

  const shapes = (() => {
    switch (comp) {
      case "horizon":
        return `<rect x="0" y="${Math.round(h * 0.62)}" width="${w}" height="${Math.round(h * 0.38)}" fill="${shift(ground, dark ? -0.25 : 0.2)}" opacity="0.85"/>`;
      case "diagonal":
        return `<polygon points="0,${h} ${Math.round(w * 0.75)},${h} 0,${Math.round(h * 0.25)}" fill="${secondary}" opacity="0.35"/>`;
      case "layered":
        return `<path d="M0,${Math.round(h * 0.7)} Q${Math.round(w * 0.3)},${Math.round(h * 0.58)} ${w},${Math.round(h * 0.76)} L${w},${h} L0,${h} Z" fill="${secondary}" opacity="0.4"/>`
          + `<path d="M0,${Math.round(h * 0.84)} Q${Math.round(w * 0.6)},${Math.round(h * 0.74)} ${w},${Math.round(h * 0.88)} L${w},${h} L0,${h} Z" fill="${shift(secondary, -0.3)}" opacity="0.5"/>`;
      case "spotlight":
        return `<ellipse cx="${Math.round(w / 2)}" cy="${Math.round(h * 0.55)}" rx="${Math.round(w * 0.3)}" ry="${Math.round(h * 0.34)}" fill="${accent}" opacity="0.14"/>`;
      case "close":
        return `<circle cx="${Math.round(w * 0.5)}" cy="${Math.round(h * 0.48)}" r="${Math.round(Math.min(w, h) * 0.3)}" fill="${accent}" opacity="0.12"/>`;
      case "radial": case "vignette": case "wide": default:
        return "";
    }
  })();

  // A vignette on every frame. It is what makes a flat gradient read as a shot
  // rather than a background, and it costs nothing.
  const vignette = `<rect width="${w}" height="${h}" fill="url(#vig)"/>`;

  return { w, h, dark, primary, secondary, accent, ground, comp, l1x, l1y, l2x, l2y, r1, r2: r2v, angle, grain, shapes, vignette };
}

export function sceneBackgroundSvg(req: SceneFrameRequest): string {
  const {
    w, h, dark, primary, secondary, accent, ground, l1x, l1y, l2x, l2y, r1, r2: r2v, angle, grain, shapes, vignette,
  } = frameParts(req);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1" gradientTransform="rotate(${angle} 0.5 0.5)">
      <stop offset="0%" stop-color="${primary}"/>
      <stop offset="55%" stop-color="${shift(primary, dark ? -0.3 : 0.2)}"/>
      <stop offset="100%" stop-color="${ground}"/>
    </linearGradient>
    <radialGradient id="l1" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${accent}" stop-opacity="${dark ? 0.5 : 0.35}"/>
      <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="l2" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${secondary}" stop-opacity="${dark ? 0.42 : 0.3}"/>
      <stop offset="100%" stop-color="${secondary}" stop-opacity="0"/>
    </radialGradient>
    <filter id="soft" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="${Math.round(Math.max(w, h) * 0.012)}"/>
    </filter>
    <radialGradient id="vig" cx="50%" cy="50%" r="72%">
      <stop offset="55%" stop-color="#000000" stop-opacity="0"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="${dark ? 0.55 : 0.22}"/>
    </radialGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#g)"/>
  <g filter="url(#soft)" opacity="0.75">${shapes}</g>
  <circle cx="${l1x}" cy="${l1y}" r="${r1}" fill="url(#l1)"/>
  <circle cx="${l2x}" cy="${l2y}" r="${r2v}" fill="url(#l2)"/>
  ${grain}
  ${vignette}
</svg>`;
}

export type SceneFrame = {
  png: Buffer;
  width: number;
  height: number;
  composition: SceneComposition;
  /** "procedural" or "supplied" — never claimed as AI when it is not. */
  source: "procedural" | "supplied";
};

/**
 * Rasterise a scene frame to PNG at the exact size asked for.
 *
 * ALWAYS the exact size. A frame one pixel off makes the renderer scale it, and
 * h264 cannot encode an odd dimension at all, so `frameSize()` in the timeline is
 * the only thing that decides these numbers and this function obeys it.
 */
export async function renderSceneFrame(req: SceneFrameRequest): Promise<SceneFrame> {
  const width = Math.max(16, Math.round(req.width));
  const height = Math.max(16, Math.round(req.height));
  const composition = req.composition || compositionForSeed(req.seed);

  if (req.backgroundFrom && req.backgroundFrom.length > 0) {
    const png = await sharp(req.backgroundFrom)
      .resize(width, height, { fit: "cover", position: "centre" })
      .png()
      .toBuffer();
    return { png, width, height, composition, source: "supplied" };
  }

  const svg = sceneBackgroundSvg({ ...req, width, height, composition });
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  return { png, width, height, composition, source: "procedural" };
}

// ===========================================================================
// §227 — DEPTH PLANES. The artwork, cut into the layers it was already made of.
//
// This is what makes tier 5 a real tier rather than a second name for tier 4.
// CAMERA_MOTION transforms ONE FLAT RASTER: a zoom, a pan, a crop. Whatever it
// does, the ratio of displacement between any two features in the picture is
// fixed, because an affine transform of one image cannot separate them. That is
// the mathematical reason a Ken Burns move never reads as a camera moving through
// a space — only as a camera moving across a photograph of one.
//
// A generative model has to ESTIMATE depth from pixels to do better. We never
// have to: we authored this artwork, so we know the stack exactly —
//
//   far   the gradient ground, and the two soft light sources: atmosphere
//   mid   the composition's own shapes (a horizon, a diagonal, the two layered
//         curves, a spotlight, a close circle)
//   near  the 26 grain particles, the closest thing to the lens
//
// and the vignette is not in the stack at all, because it belongs to the LENS.
// It is composited last and never moves, which is exactly how a real vignette
// behaves and is the detail that stops a parallax move reading as a sticker
// sliding over a photo.
// ===========================================================================

export type DepthPlane = {
  /** "far" | "mid" | "near" — how the shot moves it. */
  depth: "far" | "mid" | "near" | "lens";
  /** Transparent PNG-ready SVG, already oversized by the pad. */
  svg: string;
  /**
   * How far this plane travels as a fraction of the NEAR plane's travel.
   *
   * These numbers are the shot, and they are not arbitrary: the ratios are what a
   * viewer reads as distance. `far` at 0.12 moves barely at all, which is what
   * makes it read as far away.
   */
  rate: number;
};

/** How much bigger than the frame each plane is rendered, so a move never exposes an edge. */
export const PLANE_PAD = 0.3;

/**
 * The scene's artwork as separate depth planes.
 *
 * Built from `frameParts`, the SAME computation the flat frame uses, so a plane
 * stack and a still of the same scene are the same picture — a customer who
 * previews a still and then renders with parallax sees their scene move, not a
 * different scene.
 */
export function scenePlanes(req: SceneFrameRequest): DepthPlane[] {
  const p = frameParts(req);
  // Oversize so the travel has somewhere to come from. The frame is cut out of
  // the middle, so a plane needs half the pad on each side.
  const ow = Math.round(p.w * (1 + PLANE_PAD));
  const oh = Math.round(p.h * (1 + PLANE_PAD));
  const wrap = (body: string, defs = "") =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${ow}" height="${oh}" viewBox="0 0 ${ow} ${oh}">`
    + (defs ? `<defs>${defs}</defs>` : "") + body + "</svg>";

  // The gradient and the lights are redrawn at the oversized size rather than
  // scaled up, so the grain of the artwork is identical at every plane size.
  const far = wrap(
    `<rect width="${ow}" height="${oh}" fill="url(#g)"/>`
    + `<circle cx="${Math.round(p.l1x * (1 + PLANE_PAD))}" cy="${Math.round(p.l1y * (1 + PLANE_PAD))}" r="${Math.round(p.r1 * (1 + PLANE_PAD))}" fill="url(#l1)"/>`
    + `<circle cx="${Math.round(p.l2x * (1 + PLANE_PAD))}" cy="${Math.round(p.l2y * (1 + PLANE_PAD))}" r="${Math.round(p.r2 * (1 + PLANE_PAD))}" fill="url(#l2)"/>`,
    `<linearGradient id="g" x1="0" y1="0" x2="1" y2="1" gradientTransform="rotate(${p.angle} 0.5 0.5)">`
    + `<stop offset="0%" stop-color="${p.primary}"/>`
    + `<stop offset="55%" stop-color="${shift(p.primary, p.dark ? -0.3 : 0.2)}"/>`
    + `<stop offset="100%" stop-color="${p.ground}"/></linearGradient>`
    + `<radialGradient id="l1" cx="50%" cy="50%" r="50%">`
    + `<stop offset="0%" stop-color="${p.accent}" stop-opacity="${p.dark ? 0.5 : 0.35}"/>`
    + `<stop offset="100%" stop-color="${p.accent}" stop-opacity="0"/></radialGradient>`
    + `<radialGradient id="l2" cx="50%" cy="50%" r="50%">`
    + `<stop offset="0%" stop-color="${p.secondary}" stop-opacity="${p.dark ? 0.42 : 0.3}"/>`
    + `<stop offset="100%" stop-color="${p.secondary}" stop-opacity="0"/></radialGradient>`,
  );

  // The composition's shapes, scaled to the oversized plane. `wide`, `radial` and
  // `vignette` have no shapes at all — their mid plane is legitimately empty, and
  // an empty plane is DROPPED rather than composited as a transparent no-op that
  // would cost a filter stage for nothing.
  const midBody = p.shapes
    ? `<g filter="url(#soft)" opacity="0.75" transform="scale(${(1 + PLANE_PAD).toFixed(4)})">${p.shapes}</g>`
    : "";
  const mid = midBody
    ? wrap(midBody, `<filter id="soft" x="-20%" y="-20%" width="140%" height="140%">`
        + `<feGaussianBlur stdDeviation="${Math.round(Math.max(p.w, p.h) * 0.012)}"/></filter>`)
    : "";

  const near = wrap(`<g transform="scale(${(1 + PLANE_PAD).toFixed(4)})">${p.grain}</g>`);

  // The lens. Drawn at the FRAME size, not the plane size, because it is not in
  // the world being moved through.
  const lens = `<svg xmlns="http://www.w3.org/2000/svg" width="${p.w}" height="${p.h}" viewBox="0 0 ${p.w} ${p.h}">`
    + `<defs><radialGradient id="vig" cx="50%" cy="50%" r="72%">`
    + `<stop offset="55%" stop-color="#000000" stop-opacity="0"/>`
    + `<stop offset="100%" stop-color="#000000" stop-opacity="${p.dark ? 0.55 : 0.22}"/>`
    + `</radialGradient></defs>${p.vignette}</svg>`;

  const planes: DepthPlane[] = [{ depth: "far", svg: far, rate: 0.12 }];
  if (mid) planes.push({ depth: "mid", svg: mid, rate: 0.42 });
  planes.push({ depth: "near", svg: near, rate: 1 });
  planes.push({ depth: "lens", svg: lens, rate: 0 });
  return planes;
}

/** Rasterise the planes to transparent PNGs, in depth order. */
export async function renderScenePlanes(req: SceneFrameRequest): Promise<{ depth: DepthPlane["depth"]; rate: number; png: Buffer }[]> {
  const planes = scenePlanes(req);
  return Promise.all(planes.map(async (pl) => ({
    depth: pl.depth,
    rate: pl.rate,
    png: await sharp(Buffer.from(pl.svg)).png().toBuffer(),
  })));
}
