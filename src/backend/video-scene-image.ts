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
export function sceneBackgroundSvg(req: SceneFrameRequest): string {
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
  const r2 = Math.round(Math.max(w, h) * (0.25 + rand(req.seed, 6) * 0.25));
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
  <circle cx="${l2x}" cy="${l2y}" r="${r2}" fill="url(#l2)"/>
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
