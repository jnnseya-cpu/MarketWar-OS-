// THE BRAND'S OWN COLOURS, ON ITS OWN VIDEOS.
//
// `produce()` has taken a `palette` since Phase 2 and the frame renderer derives
// the ENTIRE picture from it — ground, gradient, shapes, accent. The product's
// only call to `produce()` passed `maxScenes`, `narrate` and `spender`, so the
// director fell through to its hardcoded default and **every video this platform
// has ever made came out in the same blue**, on a platform whose whole pitch is
// on-brand marketing content.
//
// The colours already exist: `brand-identity` distils them from the brand
// documents or measures them out of the logo's pixels, labelled with where each
// came from. Nothing joined the two.
//
// This module is the join, and it lives in `shared/` because it is a pure
// decision about colour with no I/O — the backend resolver reads the identity,
// this decides what a frame should be painted with.

import type { BrandIdentity, IdentitySource } from "@/shared/brand-identity";

/** A six-digit hex, the only shape anything here emits. */
const HEX6 = /^#?([0-9a-f]{6})$/i;
/** Three-digit shorthand, which brand documents use freely. */
const HEX3 = /^#?([0-9a-f]{3})$/i;

export type VideoPalette = {
  primary: string;
  secondary?: string;
  accent?: string;
  mood: "dark" | "light";
};

export type PaletteChoice = {
  palette: VideoPalette;
  /** Where the colours came from, carried through so the report can say. */
  source: IdentitySource;
  /** Every colour considered, in order, for the report. */
  considered: string[];
  /** Colours skipped for being unusable as a frame's primary, and why. */
  skipped: { hex: string; why: string }[];
};

/**
 * Normalise to `#rrggbb`, or null if it is not a colour at all.
 *
 * STRICT, because these strings end up inside SVG markup. The frame renderer
 * validates again on its own side and falls back — that is the layer that
 * actually closes the injection path, and this is not relied on for safety — but
 * a colour that fails here never travels at all, which is better than one that
 * travels and is silently replaced. This repository has already shipped a stored
 * XSS through an SVG canvas once.
 */
export function normaliseHex(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  const m6 = HEX6.exec(s);
  if (m6) return `#${m6[1].toLowerCase()}`;
  const m3 = HEX3.exec(s);
  if (m3) {
    const [r, g, b] = m3[1].toLowerCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return null;
}

function channels(hex: string): { r: number; g: number; b: number } {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** Perceived brightness, 0–1. The sRGB luma weights, not a plain average. */
export function luminance(hex: string): number {
  const { r, g, b } = channels(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/**
 * How much colour there is, RELATIVE to how bright the colour is (HSV's S).
 *
 * THE FIRST VERSION DIVIDED BY 255 and it was wrong in a way that matters: an
 * absolute channel spread penalises dark colours, because at low brightness the
 * spread is inherently small. `#0f172a` — a deep navy, and one of the most
 * ordinary brand colours there is — scored 0.106 and was thrown out as a
 * "neutral", so a brand whose colour is navy would have been painted in the
 * hardcoded blue exactly as before. The driver caught it on the mood check.
 *
 * Dividing by the strongest channel instead asks the right question — what
 * proportion of this colour is colour — and that navy scores 0.64 while
 * `#f8fafc` scores 0.016 and a true grey scores 0.
 */
export function saturation(hex: string): number {
  const { r, g, b } = channels(hex);
  const max = Math.max(r, g, b);
  if (max === 0) return 0; // pure black has no hue to measure
  return (max - Math.min(r, g, b)) / max;
}

/**
 * Can this colour carry a whole frame?
 *
 * A DIFFERENT QUESTION from `brand-identity`'s neutral test, which asks "is this
 * hex a structural grey I should not flag in a document" and answers with an
 * exact `r === g === b`. That is right for its question and wrong for this one:
 * `#f8fafc` is not an exact grey and would still paint a washed-out white video,
 * and a brand palette very often lists its background white first.
 *
 * So this asks what a picture needs, and says why when it refuses — the reason
 * is reported, never swallowed.
 */
export function usableAsPrimary(hex: string): { ok: true } | { ok: false; why: string } {
  const sat = saturation(hex);
  const lum = luminance(hex);
  if (sat < 0.15) return { ok: false, why: "it is a neutral — a grey, white or black cannot carry a frame's colour" };
  if (lum > 0.92) return { ok: false, why: "it is almost white, so the whole frame would wash out" };
  if (lum < 0.05) return { ok: false, why: "it is almost black, so the frame would have nothing to derive from" };
  return { ok: true };
}

/**
 * Decide a frame palette from a brand's stored colours.
 *
 * Returns null when there is nothing usable, and that matters: the caller then
 * leaves the director's own default in place rather than painting with something
 * worse. A brand with no colours on file is not a reason to render a white video.
 */
export function paletteFromColours(
  colours: readonly unknown[] | undefined,
  accentRaw: unknown,
  source: IdentitySource,
): PaletteChoice | null {
  const considered: string[] = [];
  const skipped: { hex: string; why: string }[] = [];
  const usable: string[] = [];

  for (const raw of colours || []) {
    const hex = normaliseHex(raw);
    if (!hex) continue;
    considered.push(hex);
    const verdict = usableAsPrimary(hex);
    if (verdict.ok) usable.push(hex);
    else skipped.push({ hex, why: verdict.why });
  }

  const accentHex = normaliseHex(accentRaw);
  if (accentHex && !considered.includes(accentHex)) considered.push(accentHex);

  // The accent can stand in as the primary when the palette itself is all
  // neutrals — a brand whose documents list white, grey and one orange has
  // exactly one colour, and it is the orange.
  if (!usable.length && accentHex && usableAsPrimary(accentHex).ok) usable.push(accentHex);
  if (!usable.length) return null;

  const primary = usable[0];
  const secondary = usable.find((c) => c !== primary);
  // An accent the brand actually chose beats one derived by lightening the
  // primary, which is what the frame renderer does when none is given.
  const accent = accentHex && usableAsPrimary(accentHex).ok && accentHex !== primary
    ? accentHex
    : usable.find((c) => c !== primary && c !== secondary);

  return {
    palette: {
      primary,
      secondary,
      accent,
      // DERIVED FROM THE COLOUR, not assumed. The frame builds its ground by
      // shifting the primary towards black in a dark mood and towards white in a
      // light one, so a pale brand colour on a dark ground reads as a mistake.
      mood: luminance(primary) > 0.62 ? "light" : "dark",
    },
    source,
    considered,
    skipped,
  };
}

/** The same decision, taken straight from a stored identity. */
export function paletteFromIdentity(identity: BrandIdentity | null | undefined): PaletteChoice | null {
  if (!identity) return null;
  const colours = identity.colours?.value;
  const accent = identity.accent?.value;
  // When the two disagree about provenance, report the WEAKER of the pair: a
  // measured palette with a generated accent is not a measured palette. The
  // comment in `brand-identity` is the rule — a generated value is "a proposal,
  // not a fact about the business" — and a report that overstates it is worse
  // than one that understates it.
  const sources: IdentitySource[] = [];
  if (colours?.length && identity.colours) sources.push(identity.colours.source);
  if (accent && identity.accent) sources.push(identity.accent.source);
  const source: IdentitySource = sources.includes("generated") ? "generated"
    : sources.includes("supplied") ? "supplied"
    : sources.includes("measured") ? "measured"
    : "generated";
  return paletteFromColours(colours, accent, source);
}

/** One sentence for the production report, naming the colours and their standing. */
export function paletteNote(choice: PaletteChoice): string {
  const how = choice.source === "measured" ? "measured from the brand's own logo"
    : choice.source === "supplied" ? "as the customer supplied them"
    : "proposed by the brand build and not yet confirmed";
  const skipped = choice.skipped.length
    ? ` Skipped ${choice.skipped.map((s) => s.hex).join(", ")}: ${choice.skipped[0].why}.`
    : "";
  return `Painted in the brand's colours (${[choice.palette.primary, choice.palette.secondary, choice.palette.accent].filter(Boolean).join(", ")}), ${how}.${skipped}`;
}
