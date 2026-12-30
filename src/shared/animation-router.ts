// THE ANIMATION ROUTER — the decision that makes the whole product viable.
//
// Spec §12. For every scene, pick the LEAST EXPENSIVE method that can actually
// deliver what the scene needs. That sentence has two halves and both are load-
// bearing:
//
//   "LEAST EXPENSIVE" is where the margin comes from. A ten-minute video
//   generated second-by-second through a premium video model costs a fortune;
//   the same ten minutes assembled from still images with deterministic camera
//   motion costs the images plus CPU. If the router works, the product works.
//
//   "CAN ACTUALLY DELIVER" is where the honesty comes from. §12: "Do not use a
//   lower-cost method when it materially fails the scene's requirements." A
//   still image where the brief asked for a character walking is not a cheaper
//   version of the scene, it is a wrong scene, and the customer paid for it.
//
// TWO RULES THAT ARE ABSOLUTE, because getting either wrong costs somebody money
// they did not agree to spend:
//
//   NEVER SILENTLY UPGRADE. §11 Tier 6: "Never silently upgrade a standard scene
//   into an expensive premium generation." If premium is the only thing that
//   fits and the customer has not authorised premium, the router returns
//   `needs_approval` with the price. It does not spend and apologise.
//
//   NEVER SILENTLY DOWNGRADE. If nothing affordable fits, the router returns
//   `cannot_meet` and says what would unblock it. It does not quietly render a
//   still and call it animation.
//
// PROMPT INJECTION. The router takes STRUCTURED requirements only — numbers and
// enums, never the scene's prose. That is deliberate and structural: a scene
// description imported from a customer's website or a document cannot contain a
// sentence that talks the router into a more expensive tier, because the router
// never reads a sentence. The agent that TURNS prose into these fields is the
// place that validates, and its output is schema-checked before it arrives here.

import {
  type AnimationMethod,
  ANIMATION_METHODS,
  ANIMATION_TIER,
  isPremiumMethod,
} from "@/shared/video-timeline";

// ----------------------------------------------------------- what a scene needs
// How much the SUBJECT of the shot moves. The camera is separate, because camera
// movement over a still is Tier 1 and costs nothing beyond CPU, while subject
// movement is the thing that forces a generative tier.
export type MotionDemand =
  | "none"      // a held image: a product shot, a title card, a diagram
  | "camera"    // nothing in the frame moves; the camera does (push in, pan)
  | "subtle"    // small, localised: hair in wind, steam, a blink, parallax depth
  | "moderate"  // a recognisable action from a known repertoire: wave, walk, sit
  | "complex";  // physics, interaction, crowds, anything not in a repertoire

export const MOTION_DEMANDS: MotionDemand[] = ["none", "camera", "subtle", "moderate", "complex"];
const MOTION_RANK: Record<MotionDemand, number> = { none: 0, camera: 1, subtle: 2, moderate: 3, complex: 4 };

export type QualityMode = "economy" | "standard" | "cinematic" | "premium";
export const QUALITY_MODES: QualityMode[] = ["economy", "standard", "cinematic", "premium"];

export type SceneRequirement = {
  motion: MotionDemand;
  /** How many characters must appear and be animated. 0 for a product or graphic. */
  characters: number;
  /** The scene has spoken dialogue that must be lip-synchronised to a face. */
  /**
   * A character's MOUTH MOVES ON SCREEN in this scene.
   *
   * NOT "this scene has narration". Voice-over is narration laid over pictures
   * and needs no lip-sync at all; this field means visible dialogue, which
   * requires a viseme library and one of the lip-sync methods. Confusing the two
   * makes the router refuse every scene of an ordinary narrated video — which it
   * is right to do, because nothing here can animate a mouth.
   */
  speaks: boolean;
  /** The camera moves (push, pan, tilt, dolly). Independent of subject motion. */
  cameraMove: boolean;
  /** Something must be picked up, handed over, collided with, poured, worn. */
  physicalInteraction: boolean;
  /** Typography, diagrams, charts, icons — rendered, not photographed. */
  graphics: boolean;
};

// What the scene already HAS. The router's first two choices are "use what is
// there", so this is the most valuable input it receives — §14's whole point.
export type SceneAssets = {
  /** A compatible video asset already in the library (customer footage, stock). */
  existingVideoId?: string;
  /** An animation loop already rendered for this character/action. */
  reusableAnimationId?: string;
  /** A still image for this scene, generated or uploaded. */
  stillImageId?: string;
  /**
   * A still COULD be produced for this scene, even though none exists yet.
   *
   * The distinction this draws is the one the first version of this router
   * missed, and driving a real production is what exposed it. "Has an image" and
   * "can have an image" are not the same question, and only the second one is
   * answerable at ROUTING time: the studio decides the method first and
   * generates the picture afterwards, as part of the scene's cost. Requiring
   * `stillImageId` up front therefore refused STILL and CAMERA_MOTION for every
   * scene of every new production, which routed each of them to PREMIUM — the
   * exact "silent upgrade" this module's header forbids, reached by accident
   * through a precondition rather than on purpose.
   *
   * They stay separate fields because the difference is worth real money: an
   * image that EXISTS is free and counts as reuse, and one that must be MADE
   * costs `ACTION_COST_ACU.image`. Absent, this is false, so nothing that
   * already calls this router changes behaviour.
   */
  canGenerateStill?: boolean;
  /** Foreground / midground / background separated, so parallax is possible. */
  depthLayers?: boolean;
  /** Rigged characters available, by character id. */
  riggedCharacterIds?: string[];
  /** A mouth-shape (viseme) library exists for the speaking character. */
  visemeLibrary?: boolean;
  /**
   * A synthetic-presenter provider is configured (§225).
   *
   * TALKING_CHARACTER's requirement is that SOMETHING can lip-sync this scene,
   * and there are two ways to satisfy it: a viseme set we generated for a rigged
   * character, or a provider whose avatar brings its own face and does its own
   * lip-sync. Demanding the viseme set specifically made the method unreachable
   * for the provider path — a complete avatar gateway on one side of the
   * boundary and a requirement it can never satisfy on the other.
   */
  presenterProvider?: boolean;
};

export type RouterContext = {
  /** Methods this deployment can actually execute right now (provider health, keys, workers). */
  available: AnimationMethod[];
  /** The customer's selected production mode. Raises the floor, never lowers the honesty. */
  quality: QualityMode;
  /**
   * TRUE only when the customer has EXPLICITLY chosen premium generation for
   * this production and the budget covers it. Defaults to false everywhere.
   */
  premiumAuthorised: boolean;
  /** ACUs left in this project's authorised budget. */
  remainingBudgetAcu: number;
  /** How long this scene is, in seconds — cost is per second for the paid tiers. */
  seconds: number;
  /** ACU cost per second of output, by method. Absent means free beyond CPU. */
  costPerSecondAcu?: Partial<Record<AnimationMethod, number>>;
  /** A method the customer picked by hand for this scene (§12 "allow users to override"). */
  override?: AnimationMethod;
};

// §12's priority list, verbatim, cheapest-first. The two Tier-1 methods are
// split by what they render: MOTION_GRAPHICS for typography and diagrams,
// CAMERA_MOTION for photographic or illustrated stills.
export const ROUTING_PRIORITY: AnimationMethod[] = [
  "EXISTING_VIDEO",
  "REUSED_ANIMATION",
  "STILL",
  "MOTION_GRAPHICS",
  "CAMERA_MOTION",
  "LAYERED_2_5D",
  "RIGGED_CHARACTER",
  "TALKING_CHARACTER",
  "LOCAL_GENERATIVE",
  "PREMIUM_GENERATIVE",
];

// ------------------------------------------------------------------ capability
export type Fit =
  | { meets: true }
  | { meets: false; why: string; unblockedBy?: string };

/**
 * Can this method deliver this scene? Capability only — cost, availability and
 * authorisation are decided separately, so "we cannot afford it" is never
 * confused with "it would not have worked anyway".
 */
/**
 * Is there a picture for this scene, or can there be one?
 *
 * One predicate, used by every method that animates a still, so the four of them
 * can never drift apart on what counts as "has an image".
 */
function hasOrCanMakeStill(assets: SceneAssets): boolean {
  return Boolean(assets.stillImageId) || assets.canGenerateStill === true;
}

export function methodMeets(method: AnimationMethod, req: SceneRequirement, assets: SceneAssets): Fit {
  const motion = MOTION_RANK[req.motion];

  switch (method) {
    case "EXISTING_VIDEO":
      if (!assets.existingVideoId) return { meets: false, why: "There is no existing video asset for this scene.", unblockedBy: "Upload footage, or pick a clip from the library." };
      // Real footage satisfies any motion demand — it already happened.
      return { meets: true };

    case "REUSED_ANIMATION":
      if (!assets.reusableAnimationId) return { meets: false, why: "No animation loop has been rendered for this action yet.", unblockedBy: "Render it once in this style; every later scene reuses it free." };
      if (motion > MOTION_RANK.moderate) return { meets: false, why: "A reusable loop covers a known action, not physics or interaction." };
      if (req.speaks && !assets.visemeLibrary) return { meets: false, why: "The loop has no mouth shapes, so the dialogue would not be lip-synchronised." };
      return { meets: true };

    case "STILL":
      if (motion > MOTION_RANK.none) return { meets: false, why: "The scene asks for movement and a still image does not move.", unblockedBy: "Camera motion is the next tier up and costs nothing beyond CPU." };
      if (req.cameraMove) return { meets: false, why: "The camera moves in this scene; a still frame cannot." };
      if (!hasOrCanMakeStill(assets)) return { meets: false, why: "There is no image for this scene and none can be made.", unblockedBy: "Upload an image, or enable image generation for this production." };
      return { meets: true };

    case "MOTION_GRAPHICS":
      if (!req.graphics) return { meets: false, why: "This scene is photographic or illustrated, not typography or diagrams." };
      if (req.characters > 0) return { meets: false, why: "Motion graphics draws shapes and type, not animated characters." };
      if (req.physicalInteraction) return { meets: false, why: "Nothing in a motion-graphics scene can physically interact." };
      if (motion > MOTION_RANK.moderate) return { meets: false, why: "The movement asked for is beyond what programmatic motion graphics produces." };
      return { meets: true };

    case "CAMERA_MOTION":
      if (!hasOrCanMakeStill(assets)) return { meets: false, why: "Camera motion animates an image, and this scene has none and can make none.", unblockedBy: "Upload an image, or enable image generation for this production." };
      if (motion > MOTION_RANK.camera) return { meets: false, why: "Moving the camera does not move the subject, and this scene needs the subject to move." };
      if (req.speaks) return { meets: false, why: "A still frame cannot lip-synchronise dialogue." };
      return { meets: true };

    case "LAYERED_2_5D":
      if (!hasOrCanMakeStill(assets)) return { meets: false, why: "Layered animation animates an image, and this scene has none and can make none." };
      if (!assets.depthLayers) return { meets: false, why: "The image has not been separated into foreground, midground and background.", unblockedBy: "Run depth separation on this image once; every camera angle then reuses it." };
      if (motion > MOTION_RANK.subtle) return { meets: false, why: "Parallax moves layers past each other; it does not perform an action." };
      if (req.physicalInteraction) return { meets: false, why: "Layers slide; they do not pick things up." };
      if (req.speaks) return { meets: false, why: "Depth layers carry no mouth shapes." };
      return { meets: true };

    case "RIGGED_CHARACTER": {
      const rigged = assets.riggedCharacterIds?.length || 0;
      if (req.characters === 0) return { meets: false, why: "There is no character in this scene to rig." };
      if (rigged < req.characters) return { meets: false, why: `This scene needs ${req.characters} animated character(s) and ${rigged} are rigged.`, unblockedBy: "Rig the character once in the Character Studio; every later scene and episode reuses it." };
      if (req.physicalInteraction) return { meets: false, why: "Skeletal animation covers gestures and locomotion, not handling objects convincingly." };
      if (motion > MOTION_RANK.moderate) return { meets: false, why: "The action asked for is outside the standard gesture and locomotion repertoire." };
      if (req.speaks && !assets.visemeLibrary) return { meets: false, why: "The character speaks and has no mouth-shape library." };
      return { meets: true };
    }

    case "TALKING_CHARACTER":
      if (!req.speaks) return { meets: false, why: "Nobody speaks in this scene, so audio-driven mouth animation has nothing to drive it." };
      if (req.characters === 0) return { meets: false, why: "There is no character to animate." };
      // EITHER mouth shapes we made, OR a provider that brings its own face.
      if (!assets.visemeLibrary && !assets.presenterProvider) {
        return {
          meets: false,
          why: "Nothing can lip-synchronise this scene: there is no mouth-shape library for a rigged character and no presenter provider configured.",
          unblockedBy: "Generate the viseme set once — it then covers every language this character ever speaks — or set an avatar provider key and use a synthetic presenter.",
        };
      }
      // A PROVIDER AVATAR IS A PERFORMANCE, NOT A RIG. The two limits below are
      // real for a rigged character — its gesture repertoire is what we built —
      // and wrong for a presenter, who is filmed to the waist saying a script
      // and is neither handling objects nor performing stunts either way.
      if (!assets.presenterProvider) {
        if (req.physicalInteraction) return { meets: false, why: "A talking character animates the face and gestures, not object handling." };
        if (motion > MOTION_RANK.moderate) return { meets: false, why: "The body movement asked for is beyond the gesture repertoire." };
      } else if (req.physicalInteraction) {
        return { meets: false, why: "A synthetic presenter delivers a script to camera; it cannot handle or demonstrate an object." };
      }
      return { meets: true };

    case "LOCAL_GENERATIVE":
      if (!hasOrCanMakeStill(assets)) return { meets: false, why: "Local image-to-video needs a starting image, and this scene has none and can make none." };
      if (motion > MOTION_RANK.moderate) return { meets: false, why: "Short self-hosted image-to-video does not hold up for physics, interaction or crowd action." };
      return { meets: true };

    case "PREMIUM_GENERATIVE":
      // The tier of last resort. It is the only one that claims to meet
      // everything, and it is also the only one that charges per second.
      return { meets: true };
  }
}

// --------------------------------------------------------------------- costing
/**
 * Tiers that a THIRD PARTY bills us for, per second of output.
 *
 * Tiers below this cost CPU and nothing else, so zero is the right price for
 * them. At and above it, somebody sends an invoice.
 */
// §227: SIX, NOT FIVE, and the comment above is why. Tier 5 is LOCAL_generative —
// self-hosted, by its own name — and nobody sends us an invoice for our own CPU.
// `video-budget.ts` has always priced it as machine time (`priceRenderMinutes`),
// so the two modules disagreed for as long as the tier was unimplemented and the
// disagreement cost nothing. Now that it renders, the floor at 5 would have made
// an unpriced tier-5 scene fall through to UNKNOWN_PAID_ACU_PER_SECOND — 40 ACU a
// second for a render that costs the same CPU as a camera move.
export const PAID_TIER_FLOOR = 6;

export function isPaidMethod(method: AnimationMethod): boolean {
  return ANIMATION_TIER[method] >= PAID_TIER_FLOOR;
}

/**
 * A conservative per-second price for a paid tier when the caller supplied none.
 *
 * NOT a real price — the real ones come from the wallet, through
 * `costPerSecondAcu`, and this module is in `shared/` so it cannot read them
 * itself. This is the floor that stops the absence of a price being read as
 * FREE, which is what it used to mean and which broke the router twice over:
 * a premium tier priced at 0 passed the budget check whatever the budget was,
 * and `needs_approval` — whose test is `costAcu > 0` — became unreachable, so a
 * scene that merely needed authorisation came back as "nothing can deliver it".
 * Erring high is the only safe direction: it can make the router ASK when it
 * might not have needed to, and it can never make it spend money it has not
 * confirmed it has.
 */
export const UNKNOWN_PAID_ACU_PER_SECOND = 40;

export function methodCostAcu(method: AnimationMethod, ctx: RouterContext): number {
  const per = ctx.costPerSecondAcu?.[method];
  const known = Number.isFinite(per) && (per as number) > 0;
  if (!known) {
    // A CPU-only tier really is free. A paid one with no price is UNKNOWN, and
    // unknown must never resolve to free.
    if (!isPaidMethod(method)) return 0;
    return Math.ceil(UNKNOWN_PAID_ACU_PER_SECOND * Math.max(0, ctx.seconds));
  }
  return Math.ceil((per as number) * Math.max(0, ctx.seconds));
}

// §26: the modes are NOT identical in motion quality, and the floor a mode sets
// is a floor on METHOD, not a licence to spend. Economy refuses the paid tiers
// outright; premium merely permits them once the customer has authorised.
const MODE_MAX_TIER: Record<QualityMode, number> = {
  economy: 1,    // reuse, stills, camera motion, motion graphics — nothing generative
  standard: 4,   // adds parallax, rigged characters, talking characters
  // §227: THIS CEILING NOW BUYS DEPTH. §226 measured it as buying nothing — tier
  // 5 had a tier, a price and a name and no implementation, so a customer who
  // chose cinematic got a byte-identical file. LOCAL_GENERATIVE is now self-hosted
  // parallax: the scene's own artwork cut into depth planes that travel at
  // different rates, which is the one thing a transform of a single raster cannot
  // do. It needs no provider and no key, because it is our own ffmpeg.
  cinematic: 5,  // adds self-hosted parallax — our own CPU, no provider
  premium: 6,    // adds third-party generative video, still subject to authorisation
};

export function modeAllows(method: AnimationMethod, quality: QualityMode): boolean {
  return ANIMATION_TIER[method] <= MODE_MAX_TIER[quality];
}

// ------------------------------------------------------------------- the result
export type MethodVerdict = {
  method: AnimationMethod;
  tier: number;
  costAcu: number;
  available: boolean;
  allowedByMode: boolean;
  fit: Fit;
  /** The single reason this method was not chosen, or null if it was eligible. */
  blockedBy: string | null;
};

/**
 * A decision ALWAYS says which scene it is about.
 *
 * The first version of this type did not, and the decisions were returned in
 * input order for the caller to zip back up by index. That is this repository's
 * most-repeated defect — a value that exists on one side of a boundary and never
 * crosses it — and it fails silently: a filter, a sort or a skipped scene
 * anywhere between here and the renderer shifts the array by one and every scene
 * is then rendered with its neighbour's method, with nothing to warn anybody.
 * `sceneId` is optional only because `routeScene` can be asked about a scene that
 * does not exist yet; `routeProduction` always fills it in.
 */
export type RouteDecision =
  | {
      outcome: "routed";
      sceneId?: string;
      method: AnimationMethod;
      tier: number;
      costAcu: number;
      premium: boolean;
      why: string;
      overridden: boolean;
      verdicts: MethodVerdict[];
    }
  | {
      outcome: "needs_approval";
      sceneId?: string;
      /** The cheapest method that would work, which happens to be a paid tier. */
      method: AnimationMethod;
      tier: number;
      costAcu: number;
      why: string;
      verdicts: MethodVerdict[];
    }
  | {
      outcome: "cannot_meet";
      sceneId?: string;
      why: string;
      /** What the customer or the studio could do to make this scene possible. */
      unblockedBy: string[];
      verdicts: MethodVerdict[];
    };

/**
 * Choose the animation method for one scene.
 *
 * The order of the checks is the whole algorithm: capability, then mode, then
 * availability, then authorisation, then budget. Each rejection is recorded with
 * its reason, so the UI can show the customer why their scene costs what it
 * costs rather than a number with no explanation behind it.
 */
export function routeScene(req: SceneRequirement, assets: SceneAssets, ctx: RouterContext): RouteDecision {
  const available = new Set(ctx.available);
  const verdicts: MethodVerdict[] = [];

  for (const method of ROUTING_PRIORITY) {
    const fit = methodMeets(method, req, assets);
    const costAcu = methodCostAcu(method, ctx);
    const isAvailable = available.has(method);
    const allowedByMode = modeAllows(method, ctx.quality);

    let blockedBy: string | null = null;
    if (!fit.meets) blockedBy = fit.why;
    else if (!allowedByMode) blockedBy = `${ctx.quality.charAt(0).toUpperCase() + ctx.quality.slice(1)} mode does not use this method — it sits above the tier this mode renders at.`;
    else if (!isAvailable) blockedBy = "Not available in this deployment right now.";
    else if (isPremiumMethod(method) && !ctx.premiumAuthorised) blockedBy = "Premium generation has not been authorised for this production.";
    else if (costAcu > ctx.remainingBudgetAcu) blockedBy = `Would cost ${costAcu} ACUs and ${ctx.remainingBudgetAcu} remain in the authorised budget.`;

    verdicts.push({ method, tier: ANIMATION_TIER[method], costAcu, available: isAvailable, allowedByMode, fit, blockedBy });
  }

  // --- the customer's own choice comes first, but is still checked.
  if (ctx.override) {
    const v = verdicts.find((x) => x.method === ctx.override);
    if (v && !v.blockedBy) {
      return {
        outcome: "routed", method: v.method, tier: v.tier, costAcu: v.costAcu,
        premium: isPremiumMethod(v.method), overridden: true,
        why: `You chose ${label(v.method)} for this scene.`,
        verdicts,
      };
    }
    if (v && v.blockedBy) {
      // An override that cannot run is NOT silently replaced — that is the
      // "silent downgrade" defect wearing a different hat. Say why, and let the
      // caller decide whether to fall back.
      return {
        outcome: "cannot_meet",
        why: `You chose ${label(ctx.override)} for this scene, and it cannot run: ${v.blockedBy}`,
        unblockedBy: [v.fit.meets ? v.blockedBy : (v.fit.unblockedBy || v.fit.why)].filter(Boolean) as string[],
        verdicts,
      };
    }
  }

  // --- the cheapest eligible method wins.
  let chosen = verdicts.find((v) => !v.blockedBy);

  // --- EXCEPT THAT A QUALITY MODE IS A REQUEST, NOT JUST A CEILING (§227).
  //
  // The cheapest-wins rule is right for `economy` and `standard`, where the
  // customer asked for a video. It is wrong for `cinematic`, where they asked for
  // a BETTER ONE and, until tier 5 had an implementation, got a byte-identical
  // file for their trouble — §226 measured exactly that.
  //
  // So above standard the best LOCAL method wins instead of the cheapest. The two
  // limits that keep this honest:
  //   • NOT PAID. A method a third party invoices us for is never auto-selected,
  //     however high the quality mode — premium generation stays a decision the
  //     customer makes, which is the rule §221 established and this must not undo.
  //   • STILL BLOCKED BY BUDGET. The upgrade goes through the same `blockedBy`
  //     verdict as everything else, so a scene that cannot afford the richer
  //     render keeps the cheaper one rather than overrunning the authorisation.
  if (chosen && (ctx.quality === "cinematic" || ctx.quality === "premium")) {
    const best = verdicts
      .filter((v) => !v.blockedBy && !isPaidMethod(v.method))
      .reduce((a, b) => (b.tier > a.tier ? b : a), chosen);
    if (best.tier > chosen.tier) chosen = best;
  }

  if (chosen) {
    return {
      outcome: "routed", method: chosen.method, tier: chosen.tier, costAcu: chosen.costAcu,
      premium: isPremiumMethod(chosen.method), overridden: false,
      why: whyChosen(chosen, verdicts),
      verdicts,
    };
  }

  // --- nothing eligible. Separate the two reasons, because they ask different
  // things of the customer.
  //
  // (a) Something WOULD work but needs authorisation or budget. Ask.
  // "Would work, but somebody has to say yes." A paid tier qualifies whether or
  // not a price reached this module — asking depends on the method being paid,
  // never on a cost figure that may simply not have been supplied.
  const payable = verdicts.find((v) => v.fit.meets && v.allowedByMode && v.available && (v.costAcu > 0 || isPaidMethod(v.method)));
  if (payable) {
    const reason = isPremiumMethod(payable.method) && !ctx.premiumAuthorised
      ? `This scene needs ${label(payable.method)}, which is charged per second. Nothing cheaper can deliver it: ${cheapestFailure(verdicts)}`
      : `This scene needs ${label(payable.method)} at ${payable.costAcu} ACUs, and ${ctx.remainingBudgetAcu} remain in the authorised budget.`;
    return { outcome: "needs_approval", method: payable.method, tier: payable.tier, costAcu: payable.costAcu, why: reason, verdicts };
  }

  // (b) Nothing can deliver it at all. Say what would change that.
  const unblockedBy = verdicts
    .flatMap((v) => (v.fit.meets ? [] : v.fit.unblockedBy ? [v.fit.unblockedBy] : []));
  return {
    outcome: "cannot_meet",
    why: `No animation method available here can deliver this scene. ${cheapestFailure(verdicts)}`,
    unblockedBy: Array.from(new Set(unblockedBy)),
    verdicts,
  };
}

function cheapestFailure(verdicts: MethodVerdict[]): string {
  const first = verdicts.find((v) => !v.fit.meets);
  return first ? `${label(first.method)}, the cheapest option, was ruled out because: ${first.fit.meets ? "" : first.fit.why}` : "";
}

function whyChosen(chosen: MethodVerdict, verdicts: MethodVerdict[]): string {
  const cheaperRejected = verdicts.slice(0, verdicts.indexOf(chosen)).filter((v) => v.blockedBy);
  if (!cheaperRejected.length) return `${label(chosen.method)} — the cheapest method there is, and it fits.`;
  const last = cheaperRejected[cheaperRejected.length - 1];
  return `${label(chosen.method)} at ${chosen.costAcu} ACUs. ${cheaperRejected.length} cheaper method(s) were ruled out first — the closest was ${label(last.method)}: ${last.blockedBy}`;
}

export function label(m: AnimationMethod): string {
  switch (m) {
    case "STILL": return "a held image";
    case "EXISTING_VIDEO": return "footage you already have";
    case "REUSED_ANIMATION": return "an animation loop already rendered";
    case "CAMERA_MOTION": return "camera motion over the image";
    case "MOTION_GRAPHICS": return "programmatic motion graphics";
    case "LAYERED_2_5D": return "layered 2.5D parallax";
    case "RIGGED_CHARACTER": return "rigged character animation";
    case "TALKING_CHARACTER": return "audio-driven talking character";
    case "LOCAL_GENERATIVE": return "local generative motion";
    case "PREMIUM_GENERATIVE": return "premium generative video";
  }
}

// ---------------------------------------------------------------- whole-project
export type ProductionRouting = {
  decisions: RouteDecision[];
  totalAcu: number;
  premiumSeconds: number;
  totalSeconds: number;
  /** §04's headline distribution, MEASURED from the routing rather than assumed. */
  premiumShare: number;
  blocked: number;
  awaitingApproval: number;
  byMethod: Record<string, number>;
};

/**
 * Route a whole production and report the distribution that actually came out.
 *
 * The covering document proposes a 55/25/15/5 split as a TARGET. This function
 * reports what the router really chose, which is the only number that may ever
 * be shown to anyone — §41: "Do not publish unverified savings figures."
 */
export function routeProduction(
  scenes: { sceneId?: string; req: SceneRequirement; assets: SceneAssets; seconds: number; override?: AnimationMethod }[],
  base: Omit<RouterContext, "seconds" | "override">,
): ProductionRouting {
  const decisions: RouteDecision[] = [];
  const byMethod: Record<string, number> = {};
  let totalAcu = 0, premiumSeconds = 0, totalSeconds = 0, blocked = 0, awaiting = 0;
  let remaining = base.remainingBudgetAcu;

  for (const s of scenes) {
    const d = routeScene(s.req, s.assets, { ...base, seconds: s.seconds, remainingBudgetAcu: remaining, override: s.override });
    // Stamped here, once, so no caller ever has to match a decision to a scene
    // by its position in the array.
    decisions.push(s.sceneId ? { ...d, sceneId: s.sceneId } : d);
    totalSeconds += s.seconds;
    if (d.outcome === "routed") {
      totalAcu += d.costAcu;
      // The budget shrinks as the production is planned, so scene 40 cannot be
      // promised money scene 3 already reserved (§25: "prevent simultaneous jobs
      // from exceeding the same budget").
      remaining -= d.costAcu;
      byMethod[d.method] = (byMethod[d.method] || 0) + 1;
      if (d.premium) premiumSeconds += s.seconds;
    } else if (d.outcome === "needs_approval") awaiting += 1;
    else blocked += 1;
  }

  return {
    decisions, totalAcu, premiumSeconds, totalSeconds,
    premiumShare: totalSeconds > 0 ? premiumSeconds / totalSeconds : 0,
    blocked, awaitingApproval: awaiting, byMethod,
  };
}

// Every method this build knows about, for the admin surface and the tests.
export const ALL_METHODS: readonly AnimationMethod[] = ANIMATION_METHODS;
