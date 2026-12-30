/**
 * WHAT A PRODUCTION MODE ACTUALLY IS.
 *
 * THE FIND THAT MADE THIS SECTION. `mode` has been stored on every production
 * since Phase 1, validated against the twelve of §04, refused when not
 * buildable — and it changed NOTHING. `grep -n "project.mode"` through the
 * director and the composer returns the reader, the writer and the validator,
 * and not one line of behaviour. Every buildable mode produced an identical
 * video. So `business_explainer` and `product_advert`, the last two modes marked
 * Phase 3, could have been made "buildable" by adding two strings to an array,
 * and the result would have been two more names for the same thing — which is
 * what §43 means by a placeholder presented as a completed feature, and what the
 * engineering directive means by one source of truth per concept.
 *
 * A mode is therefore defined here as the SHAPE OF THE PRODUCTION: how long it
 * runs, what its beats are and what each is for, whether it needs a voice, and
 * how it is paced. Those have consequences — a length the door refuses, a
 * storyboard skeleton with real objectives and real durations, a default framing
 * and transition per beat.
 *
 * The five modes that already worked keep working exactly as they did: their
 * shape is `freeform`, which imposes no structure, because that is an honest
 * description of what they are rather than a restriction added after the fact.
 */

// No import of `ProductionMode` on purpose: that type lives with the project
// store in `backend/`, and a shared module reaching into backend is what the
// layer gate exists to stop. The keys are checked against it where the two meet.

export type BeatPacing = "calm" | "punchy";

export type ModeBeat = {
  /** Shown to a person as the scene's objective. */
  name: string;
  /** What this beat is FOR, in the words a customer writing it should read. */
  purpose: string;
  /** Share of the production's runtime, as a percentage. Shares sum to 100. */
  sharePct: number;
  /** Below this a beat cannot do its job, whatever its share works out to. */
  minSeconds: number;
};

export type ModeShape = {
  /** One line on what this mode is for. */
  purpose: string;
  /**
   * `freeform` is a real answer: the customer builds their own scenes and the
   * studio imposes nothing. `structured` means the beats below are the shape.
   */
  kind: "freeform" | "structured";
  /**
   * For a STRUCTURED mode these are enforced by `lengthFits` and the door.
   * For a freeform one they are the store's existing clamp, shown as guidance
   * and never used to refuse — see `lengthFits`.
   */
  minSeconds: number;
  maxSeconds: number;
  /** What to offer when the customer has not said. */
  idealSeconds: number;
  beats: ModeBeat[];
  /**
   * `required` — the mode makes no sense silent and the door says so.
   * `expected` — it works silent but is worse, and that is said once.
   * `optional` — genuinely either.
   */
  narration: "required" | "expected" | "optional";
  pacing: BeatPacing;
  /** Whether this mode is built around a video the customer already has. */
  needsSource?: true;
};

/**
 * The twelve of §04, by what each actually is.
 *
 * Only the buildable ones carry a shape. A mode that cannot run has no business
 * publishing a beat structure a customer could start writing into.
 */
export const MODE_SHAPES: Record<string, ModeShape> = {
  // ---- the five that already worked. Freeform, which is what they are.
  toon_story: {
    purpose: "An illustrated story, scene by scene, in your own order.",
    kind: "freeform", minSeconds: 5, maxSeconds: 600, idealSeconds: 60,
    beats: [], narration: "optional", pacing: "calm",
  },
  image_motion: {
    purpose: "One image, given movement.",
    kind: "freeform", minSeconds: 3, maxSeconds: 120, idealSeconds: 15,
    beats: [], narration: "optional", pacing: "calm",
  },
  image_slideshow: {
    purpose: "Your own images, in order, with nothing generated.",
    kind: "freeform", minSeconds: 5, maxSeconds: 600, idealSeconds: 45,
    beats: [], narration: "optional", pacing: "calm",
  },
  marketing_video: {
    purpose: "A video built from your brand and a campaign, in whatever shape you want.",
    kind: "freeform", minSeconds: 5, maxSeconds: 600, idealSeconds: 60,
    beats: [], narration: "expected", pacing: "calm",
  },
  educational: {
    purpose: "A lesson, in chapters you set yourself.",
    kind: "freeform", minSeconds: 15, maxSeconds: 1800, idealSeconds: 180,
    beats: [], narration: "expected", pacing: "calm",
  },
  repurpose_video: {
    purpose: "A video you already have, re-cut at its own shot changes.",
    kind: "freeform", minSeconds: 3, maxSeconds: 1800, idealSeconds: 60,
    beats: [], narration: "optional", pacing: "calm", needsSource: true,
  },

  // ---- MODE J (§225). A presenter video is a person saying your script, and
  //      its shape is freeform for the same reason an explainer's is not: the
  //      script IS the structure. Narration is `required` rather than expected,
  //      which is the gateway's own judgement quoted back — "a presenter with
  //      nothing to say renders a person staring".
  //
  //      Unlike every other mode here, this one cannot run on CPU alone: a
  //      synthetic presenter is a provider render, so the door refuses to create
  //      one when no avatar provider is configured rather than accepting it and
  //      quietly producing a slideshow. That refusal is in `createProject`.
  talking_characters: {
    purpose: "A presenter — stock or a real person who has consented — saying your script on camera.",
    kind: "freeform", minSeconds: 5, maxSeconds: 600, idealSeconds: 30,
    beats: [], narration: "required", pacing: "calm",
  },

  // ---- MODE K (§226). "Hybrid" names the thing itself: each scene takes
  //      whichever delivery suits it — composed artwork, the customer's own
  //      footage, a presenter, or generated footage — rather than one method for
  //      the whole film. So its shape is freeform on purpose: imposing beats on
  //      a mode whose identity is per-scene choice would be imposing the one
  //      thing it exists not to have.
  premium_hybrid: {
    purpose: "Every method at once — composed scenes, your own footage, a presenter and generated shots in one film, each scene taking whichever suits it.",
    kind: "freeform", minSeconds: 10, maxSeconds: 900, idealSeconds: 90,
    beats: [], narration: "optional", pacing: "calm",
  },

  // ---- MODE C (§226). A short film. The beats are the oldest narrative shape
  //      there is, and they are a genuinely different production from an
  //      explainer or an advert: an advert argues, an explainer teaches, a story
  //      shows a change. Narration is OPTIONAL because a cinematic piece can
  //      carry on image and music alone — the one mode here where silence is a
  //      choice rather than an omission.
  cinematic_story: {
    purpose: "A short film: a world, something that breaks it, and what that leaves behind.",
    kind: "structured",
    // Under 30s a story has no room to turn; past three minutes it is a short
    // film rather than a piece anyone watches in a feed.
    minSeconds: 30, maxSeconds: 180, idealSeconds: 60,
    narration: "optional",
    pacing: "calm",
    beats: [
      { name: "The world", purpose: "Where we are before anything happens. One image that says it.", sharePct: 15, minSeconds: 4 },
      { name: "The disturbance", purpose: "What breaks it. Show the break, do not announce it.", sharePct: 20, minSeconds: 5 },
      { name: "The pursuit", purpose: "What they do about it, and what it costs them.", sharePct: 25, minSeconds: 6 },
      { name: "The turn", purpose: "The moment it changes. This is the shot the film is for.", sharePct: 25, minSeconds: 6 },
      { name: "What it leaves", purpose: "The last image. Nothing explained.", sharePct: 15, minSeconds: 4 },
    ],
  },

  // ---- MODE G (§226). A documentary earns belief from a sceptic, so its order
  //      is the order that persuades one: the question, what you need to know,
  //      what was actually found, the strongest objection stated FAIRLY, what it
  //      means, and where to check. The counter-point beat is the one that makes
  //      this a documentary rather than an advert with a serious voice.
  documentary: {
    purpose: "The evidence for something true, in the order a sceptic needs it.",
    kind: "structured",
    minSeconds: 60, maxSeconds: 600, idealSeconds: 150,
    narration: "required",
    pacing: "calm",
    beats: [
      { name: "The question", purpose: "What this is about, asked plainly. Not the answer yet.", sharePct: 12, minSeconds: 6 },
      { name: "The context", purpose: "What someone needs to know before the evidence means anything.", sharePct: 18, minSeconds: 8 },
      { name: "The evidence", purpose: "What was actually found. Sources, numbers, footage — the specific thing.", sharePct: 25, minSeconds: 12 },
      { name: "The counter-point", purpose: "The strongest objection, stated as its holder would state it. Fairly, or the whole piece is an advert.", sharePct: 18, minSeconds: 8 },
      { name: "What it means", purpose: "What follows from the evidence, and what does not.", sharePct: 17, minSeconds: 8 },
      { name: "Where to look", purpose: "Where a viewer checks this for themselves.", sharePct: 10, minSeconds: 5 },
    ],
  },

  // ---- MODE F. An explainer teaches someone who is deciding whether to use a
  //      thing. It is long enough to earn belief and structured so a viewer
  //      always knows where they are: situation, problem, idea, the steps, the
  //      outcome, the next move. Eight beats, because three steps is the fewest
  //      that reads as a method rather than an assertion.
  business_explainer: {
    purpose: "Explain how something works to someone deciding whether to use it.",
    kind: "structured",
    // Under 45s there is no room to show a method; past four minutes an
    // explainer is a webinar and is watched by nobody who was undecided.
    minSeconds: 45, maxSeconds: 240, idealSeconds: 90,
    narration: "required",
    pacing: "calm",
    beats: [
      { name: "The situation", purpose: "Who this is for and where they are today. Name them, not everyone.", sharePct: 12, minSeconds: 4 },
      { name: "The problem", purpose: "What goes wrong now, concretely enough that they recognise it.", sharePct: 15, minSeconds: 5 },
      { name: "The approach", purpose: "The idea in one sentence, before any detail.", sharePct: 12, minSeconds: 4 },
      { name: "How it works — first", purpose: "The first step, shown rather than claimed.", sharePct: 15, minSeconds: 5 },
      { name: "How it works — then", purpose: "The second step, and what it makes possible.", sharePct: 15, minSeconds: 5 },
      { name: "How it works — and", purpose: "The third step, which is what makes this a method and not an assertion.", sharePct: 15, minSeconds: 5 },
      { name: "What it means for you", purpose: "The outcome, in their terms. One number if you have one.", sharePct: 10, minSeconds: 4 },
      { name: "What to do next", purpose: "One action. Not three.", sharePct: 6, minSeconds: 3 },
    ],
  },

  // ---- MODE I. An advert makes someone want one, and it has seconds. The
  //      structure is the oldest one there is and it still works because the
  //      order is the argument: stop them, name the pain, show the thing, prove
  //      it, make the offer, ask.
  product_advert: {
    purpose: "Make someone want one, in under a minute.",
    kind: "structured",
    // 15s is the shortest real advert format and it is also exactly what this
    // mode's own beat floors add up to — which is not a coincidence, it is the
    // rule: a declared minimum shorter than the beats can fit produces a
    // production LONGER than the one that was asked for. `beatFloor` below is the
    // single source of that truth and a test holds every structured mode to it.
    minSeconds: 15, maxSeconds: 60, idealSeconds: 30,
    narration: "expected",
    pacing: "punchy",
    beats: [
      { name: "The hook", purpose: "The first three seconds decide the rest. Open on the most surprising true thing you have.", sharePct: 10, minSeconds: 2 },
      { name: "The pain", purpose: "What it costs them to carry on as they are.", sharePct: 18, minSeconds: 2 },
      { name: "The product", purpose: "The thing itself, on screen, doing what it does.", sharePct: 22, minSeconds: 3 },
      { name: "The proof", purpose: "One specific checkable claim. A number, a name, or a before and after.", sharePct: 22, minSeconds: 3 },
      { name: "The offer", purpose: "What they get and what it costs. Say the price.", sharePct: 16, minSeconds: 3 },

      { name: "The call to action", purpose: "Where to go, in four words.", sharePct: 12, minSeconds: 2 },
    ],
  },
};

/**
 * The least a mode's beats can occupy: the sum of their own floors.
 *
 * A mode whose declared `minSeconds` is below this cannot be produced at its own
 * stated minimum — every beat sits on its floor and the total comes out LONGER
 * than the length asked for. Measured, not assumed: the first version of
 * `product_advert` declared 10s against floors adding to 16s, and a 10-second
 * advert came back as 16 seconds.
 */
export function beatFloor(mode: string): number {
  const shape = shapeFor(mode);
  if (!shape) return 0;
  return Math.round(shape.beats.reduce((n, b) => n + b.minSeconds, 0) * 10) / 10;
}

/** The shape of a mode, or null for one that has none (it cannot run yet). */
export function shapeFor(mode: string): ModeShape | null {
  return MODE_SHAPES[mode] || null;
}

/**
 * Does this length suit this mode?
 *
 * A REAL CONSEQUENCE, which is the point of the section: a 5-second explainer and
 * a 4-minute advert are both things a customer can currently ask for and neither
 * is the thing they think they are asking for. The refusal names the bound and
 * why it exists rather than clamping silently, because a production that quietly
 * became a different length is worse than one that was refused.
 */
export function lengthFits(mode: string, seconds: number): { ok: true } | { ok: false; why: string } {
  const shape = shapeFor(mode);
  if (!shape) return { ok: true }; // not our question — `modeBuildable` refuses it first

  // A FREEFORM MODE IS NEVER REFUSED FOR ITS LENGTH. Its whole promise is "you
  // build the scenes; nothing is imposed", and a minimum is an imposition. The
  // first version of this bounded them too, and it refused a 3-second branded
  // production and a 4-second settings production that had worked since Phase 2
  // — six driver checks caught it. Their lengths are still clamped by the store
  // exactly as they always were; clamping is not refusing.
  if (shape.kind !== "structured") return { ok: true };

  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return { ok: false, why: "A production needs a length in seconds." };
  if (s < shape.minSeconds) {
    return {
      ok: false,
      why: `${Math.round(s)}s is too short for this: ${shape.purpose.toLowerCase().replace(/\.$/, "")} needs at least ${shape.minSeconds}s. ${shortReason(mode)}`,
    };
  }
  if (s > shape.maxSeconds) {
    return {
      ok: false,
      why: `${Math.round(s)}s is too long for this — ${shape.maxSeconds}s is the most. ${longReason(mode)}`,
    };
  }
  return { ok: true };
}

function shortReason(mode: string): string {
  if (mode === "business_explainer") return "Under that there is no room to show a method, only to claim one.";
  if (mode === "product_advert") return "Under that there is no argument, only a logo.";
  return "";
}

function longReason(mode: string): string {
  if (mode === "business_explainer") return "Past four minutes an explainer is a webinar, and nobody who was undecided watches it.";
  if (mode === "product_advert") return "Past a minute it is not an advert, and no feed will carry it as one.";
  return "";
}

export type BeatScene = {
  order: number;
  objective: string;
  description: string;
  targetSeconds: number;
  /** The framing this beat wants, as the studio's own percentages. */
  fromPct: number;
  toPct: number;
  /** How this beat joins the next. The last one's is ignored. */
  transition: string;
  cameraMove: string;
};

/**
 * Turn a mode's beats into a storyboard skeleton of real scenes.
 *
 * WHAT THIS IS NOT: it does not write the customer's script. Every scene comes
 * back with its objective, what the beat is for, and a duration — and an empty
 * narration, because inventing words and presenting them as the customer's
 * message would be exactly the faked content the directive forbids. A skeleton
 * clearly labelled as a skeleton is honest; a filled-in one is not.
 *
 * THE DURATIONS ADD UP. Each beat takes its share, every beat is raised to its
 * own minimum, the overshoot that raising causes is taken back from the beats
 * that have room, and the last beat absorbs the rounding — so the scenes always
 * total the length asked for. The §222 lesson: a planner that loses a second off
 * the end is a planner that will one day lose a shot.
 */
export function beatPlan(mode: string, totalSeconds: number): BeatScene[] {
  const shape = shapeFor(mode);
  if (!shape || shape.kind !== "structured" || !shape.beats.length) return [];
  const total = Math.min(shape.maxSeconds, Math.max(shape.minSeconds, Number(totalSeconds) || shape.idealSeconds));

  // 1. by share
  const secs = shape.beats.map((b) => (total * b.sharePct) / 100);

  // 2. raise anything under its own minimum
  for (let i = 0; i < secs.length; i++) secs[i] = Math.max(secs[i], shape.beats[i].minSeconds);

  // 3. give back what raising took, from the beats that have room above their
  //    own minimum, in proportion to that room. Without this a short production
  //    comes out longer than it was asked for.
  let over = secs.reduce((n, s) => n + s, 0) - total;
  for (let guard = 0; guard < 8 && over > 0.001; guard++) {
    const room = secs.map((s, i) => Math.max(0, s - shape.beats[i].minSeconds));
    const totalRoom = room.reduce((n, r) => n + r, 0);
    if (totalRoom <= 0.001) break; // every beat is at its floor; the length bound is what refuses this
    const take = Math.min(over, totalRoom);
    for (let i = 0; i < secs.length; i++) secs[i] -= (room[i] / totalRoom) * take;
    over = secs.reduce((n, s) => n + s, 0) - total;
  }

  // 4. round to a tenth, then put the rounding error where it does no harm.
  //    The last beat takes the remainder — but it also has a floor, and when the
  //    remainder falls under that floor the floor wins and the production comes
  //    out LONGER than it was asked for. Measured: a 45s explainer came back as
  //    45.1s. So the shortfall is taken from the longest beat that has room,
  //    which is the one that misses a tenth of a second least.
  const rounded = secs.map((x) => Math.round(x * 10) / 10);
  const lastIdx = rounded.length - 1;
  const beforeLast = rounded.slice(0, lastIdx).reduce((n, x) => n + x, 0);
  let lastSeconds = Math.round((total - beforeLast) * 10) / 10;
  const lastFloor = shape.beats[lastIdx].minSeconds;
  if (lastSeconds < lastFloor) {
    let shortfall = Math.round((lastFloor - lastSeconds) * 10) / 10;
    lastSeconds = lastFloor;
    for (let guard = 0; guard < 40 && shortfall > 0.001; guard++) {
      // The longest beat with room above its own floor, recomputed each tenth so
      // one beat is never stripped while another sits untouched.
      let pick = -1, best = 0;
      for (let i = 0; i < lastIdx; i++) {
        const room = Math.round((rounded[i] - shape.beats[i].minSeconds) * 10) / 10;
        if (room > 0.001 && rounded[i] > best) { best = rounded[i]; pick = i; }
      }
      if (pick < 0) break; // nothing has room; `lengthFits` is what refuses this
      const take = Math.min(0.1, shortfall);
      rounded[pick] = Math.round((rounded[pick] - take) * 10) / 10;
      shortfall = Math.round((shortfall - take) * 10) / 10;
    }
  }
  rounded[lastIdx] = lastSeconds;

  const punchy = shape.pacing === "punchy";
  const out: BeatScene[] = [];
  for (let i = 0; i < shape.beats.length; i++) {
    const b = shape.beats[i];
    const last = i === shape.beats.length - 1;
    const seconds = rounded[i];
    out.push({
      order: i,
      objective: b.name,
      description: b.purpose,
      targetSeconds: seconds,
      // A punchy mode pushes in across every beat — the studio's own keyframed
      // framing from §220, not a second mechanism. A calm one holds, and lets
      // the camera-move preset do the work.
      fromPct: 100,
      toPct: punchy ? 112 : 100,
      transition: punchy && !last ? "crossfade" : "cut",
      cameraMove: punchy ? "hold" : "ken_burns",
    });
  }
  return out;
}

/** One line a person can read about what a skeleton will be. */
export function shapeSummary(mode: string, seconds: number): string {
  const shape = shapeFor(mode);
  if (!shape) return "This mode has no structure of its own.";
  if (shape.kind === "freeform") {
    return `${shape.purpose} You build the scenes; nothing is imposed.`;
  }
  const plan = beatPlan(mode, seconds);
  const total = plan.reduce((n, s) => n + s.targetSeconds, 0);
  return `${shape.beats.length} beats across ${Math.round(total)}s — ${plan.map((p) => p.objective).join(" · ")}.`;
}
