/**
 * WHAT THE PUBLIC PAGES ARE ALLOWED TO SAY ABOUT THE VIDEO STUDIO.
 *
 * The same discipline as `plan-claims.ts`, for the same reason. That file exists
 * because the landing page and /choose-plan each kept a hand-written list of
 * selling points for the same plans, the two drifted, and one of the places they
 * drifted to was false — "White-label included" against a £149 add-on. The word
 * now comes from the number.
 *
 * The studio is the same shape of risk. Which videos a customer can actually make
 * is decided by `BUILDABLE_MODES` and by whether a mode has a shape at all, and
 * both of those have changed four times in the last five sections. A sentence
 * typed onto a marketing page is out of date the next time a mode ships, and the
 * direction it drifts in is always the same: the page keeps selling what was
 * removed and stays silent about what was added. §222 and §223 both shipped with
 * nothing on any public page saying so.
 *
 * So the list of what you can make is DERIVED here, and `tests/public-claims`
 * holds `MODE_SHAPES` and `BUILDABLE_MODES` to each other.
 *
 * WHAT MAY NOT BE SAID HERE, ever, whatever a page wants:
 *
 *  - A SAVINGS FIGURE. §41 of the brief is explicit: 80–95 % is an engineering
 *    target to be validated, not a commercial claim, and unverified savings
 *    figures are not published. Nothing in this file states a percentage saved,
 *    and `noSavingsClaim` is the test that keeps it that way.
 *  - A CLAIM ABOUT GENERATED FOOTAGE AS THOUGH IT WERE PROVEN. The Veo/Sora path
 *    is built, priced, gated and refused-on-no-balance, and no live provider
 *    render has been verified. It is described as what it is — an option that
 *    needs a key and explicit authorisation — never as a result anyone has seen.
 */

import { MODE_SHAPES, shapeFor, type ModeShape } from "@/shared/video-modes";

/** A production mode as a customer would read it. */
export type VideoModeClaim = {
  mode: string;
  /** The plain name, e.g. "product advert". */
  label: string;
  purpose: string;
  /** "A structure of its own" or "You build the scenes". */
  shape: string;
  /** Only for a structured mode: its beats, in order. */
  beats?: string[];
  lengthNote: string;
};

const pretty = (mode: string): string => mode.replace(/_/g, " ");

/**
 * Every video a customer can actually make, from the modes themselves.
 *
 * A mode without a shape is not listed, which is the same rule the dashboard
 * uses: one that cannot run has no business appearing in a list of what you can
 * make, and §43 calls a button for it a placeholder.
 */
export function videoModeClaims(): VideoModeClaim[] {
  return Object.entries(MODE_SHAPES).map(([mode, shape]: [string, ModeShape]) => ({
    mode,
    label: pretty(mode),
    purpose: shape.purpose,
    shape: shape.kind === "structured"
      ? `${shape.beats.length} beats, in order`
      : "You build the scenes; nothing is imposed",
    beats: shape.kind === "structured" ? shape.beats.map((b) => b.name) : undefined,
    lengthNote: shape.kind === "structured"
      ? `${shape.minSeconds}–${shape.maxSeconds}s, and a length outside that is refused with the reason`
      : "Any length you like",
  }));
}

/** How many kinds of video the studio can make today. Derived, never typed. */
export function buildableVideoCount(): number {
  return Object.keys(MODE_SHAPES).length;
}

/**
 * The four modes that need a provider key, and the eight that need nothing.
 *
 * §226: the catalogue reached twelve, and twelve is NOT what a customer can make
 * on a fresh account. A presenter needs an avatar provider; a short film, a
 * documentary and a hybrid need a generated-footage provider. Saying "twelve"
 * without saying that is the §43 placeholder dressed as a count, so every public
 * sentence that uses the number uses this split instead of the bare total.
 */
export const MODES_NEEDING_A_PROVIDER = [
  "talking_characters", "cinematic_story", "documentary", "premium_hybrid",
] as const;

export function keylessVideoCount(): number {
  return Object.keys(MODE_SHAPES).filter(
    (m) => !(MODES_NEEDING_A_PROVIDER as readonly string[]).includes(m),
  ).length;
}

/**
 * The one sentence a marketing page may use for the list of productions.
 *
 * Derived so that shipping a mode updates the page and retiring one cannot leave
 * it selling something that is gone.
 */
export function videoModesSentence(): string {
  const claims = videoModeClaims();
  const structured = claims.filter((c) => c.beats);
  const free = claims.filter((c) => !c.beats);
  // Read aloud, four structured modes joined by "and" four times was a list that
  // had stopped being a sentence. The structured ones are a clause of their own.
  const shapes = structured.map(
    (c) => `a ${c.label} (${(c.beats ?? []).length} beats, ${c.lengthNote.split(",")[0]})`,
  );
  const last = shapes.pop();
  const shapeList = shapes.length ? `${shapes.join(", ")} and ${last}` : String(last);
  // AND THE SPLIT HAS TO BE VISIBLE, not just counted. Listing a presenter and a
  // hybrid among the freeform modes after saying "8 with no keys" leaves the
  // reader to work out which two are which; naming them is the honest shape.
  const needsKey = (c: { mode: string }) =>
    (MODES_NEEDING_A_PROVIDER as readonly string[]).includes(c.mode);
  const freeKeyless = free.filter((c) => !needsKey(c)).map((c) => c.label);
  const provider = claims.filter(needsKey).map((c) => c.label);
  return `${claims.length} kinds of video — ${keylessVideoCount()} of them with no keys at all. `
    + `Freeform and ready now: ${freeKeyless.join(", ")}. `
    + `With a structure of their own: ${shapeList}. `
    + `Needing a provider key: ${provider.join(", ")}.`;
}

/**
 * What a structured mode's beats are, for a page that wants to show the shape.
 * Returns an empty array for a freeform mode rather than inventing a structure.
 */
export function beatNames(mode: string): string[] {
  const shape = shapeFor(mode);
  if (!shape || shape.kind !== "structured") return [];
  return shape.beats.map((b) => b.name);
}

/**
 * THE SENTENCES THAT ARE TRUE WITH NO PROVIDER KEY AT ALL.
 *
 * Every one of these is proven by a measurement in the driver, which is why they
 * are the ones a page may lead with. They are deliberately separate from
 * `needsConfiguring` below: mixing the two is how a page ends up implying that
 * something gated is something included.
 */
export const PROVEN_WITHOUT_KEYS: readonly string[] = [
  "Scene length is measured from the narration audio, not guessed from the word count.",
  "Every scene is routed to the cheapest method that can actually deliver it.",
  "The artwork takes your brand's own colours, and a scene is re-rendered when you change them.",
  "A video you already have can be re-cut at its own shot changes, with no AI involved at all.",
  "Captions, a music bed and the framing of each scene can be changed after the video exists, without paying to make it again.",
  "A long film is finished by continuing, and nothing already rendered is ever rendered twice.",
  // §227: tier 5. The one capability above a flat camera move that every account
  // has, because it is our own ffmpeg compositing artwork we drew ourselves.
  // Measured at a 7.6x near/far displacement ratio — a depth cue that no transform
  // of a single image can produce.
  "Cinematic quality cuts each scene into depth planes and moves them at different rates, so the foreground travels further than the background. Real parallax, rendered on our own machines, with no provider key and no extra charge.",
] as const;

/**
 * THE SENTENCES THAT NEED SOMETHING SET UP, each naming what.
 *
 * A capability table that lists one of these beside the proven ones is offering
 * the wrong thing, which is the §43 failure in its most expensive form: a
 * customer buys for the row that was never switched on.
 */
export const NEEDS_CONFIGURING: readonly { claim: string; needs: string }[] = [
  {
    claim: "Finishing a video into an MP4",
    needs: "the platform running somewhere with FFmpeg — everything before the render is saved and works anywhere",
  },
  {
    claim: "Narration in a real voice",
    needs: "a voice provider key; without one the storyboard, routing, pricing and authorisation all still work",
  },
  {
    claim: "A presenter saying your script on camera",
    needs: "an avatar provider key, and a consent record for anyone real — it is billed per minute of script, refused outright for medical, financial, political and news-style scripts, and a face without consent on record does not render",
  },
  {
    claim: "Generated footage of a scene that cannot be composed",
    needs: "a generative video key, and your explicit authorisation per production — it is billed per second of output and the production waits rather than spending without it",
  },
] as const;

/**
 * Nothing in this module may state a percentage saved.
 *
 * §41: 80–95 % is an engineering target to be validated, not a guaranteed
 * commercial claim, and unverified savings figures are not published. This is the
 * function the test calls, so the rule lives next to the sentences it governs
 * rather than in a test file nobody reads while writing copy.
 */
export function noSavingsClaim(text: string): boolean {
  // NARROWED AFTER IT FAILED ON CONTENT THAT WAS FINE. The first version
  // included "off" and "reduction", and it fired on a feature page asking "Why
  // does 20% off hurt so much?" — an article about the customer's OWN
  // discounting, which has nothing to do with §41. A guard that fires on
  // legitimate content gets switched off, and then it is guarding nothing.
  //
  // What §41 actually forbids is a SAVINGS FIGURE ATTRIBUTED TO THIS PLATFORM,
  // so that is what is matched: cheaper, saved, saving(s) — the words that only
  // read as our own claim — and never a discount or a generic reduction.
  return !/\b\d{1,3}\s?%\s*(cheaper|saved|savings?)\b/i.test(text)
    && !/\bsav(e|es|ing)\s+(up\s+to\s+)?\d{1,3}\s?%/i.test(text)
    && !/\b\d{1,3}\s?[-–]\s?\d{1,3}\s?%\s*(cheaper|saved|savings?)\b/i.test(text);
}
