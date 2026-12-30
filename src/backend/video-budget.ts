// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// THE COST CONTROLLER — §25.
//
// The spec's instruction is short and absolute: "Never allow an AI agent to
// bypass the cost controller." The way to honour that is not vigilance, it is
// architecture — so this module owns the only answer to "may this production
// spend?" and the director asks it before every stage that could cost money.
//
// WHAT THIS IS NOT. It is NOT a ledger. MarketWar OS already has one
// (`wallet.ts`), it is idempotent, it has a grace window, it reverses on refund,
// and it enforces the owner's pricing law — price is the higher of 4× provider
// cost and the minimum that still nets 100% once infrastructure, payment fees
// and wastage are loaded in. A second ledger here would be a second answer to
// "what does the customer owe", which is the worst defect a money system can
// have. So:
//
//   • Every PRICE in this file is read from `ACTION_COST_ACU`,
//     `videoRenderAcus()` or `priceRenderMinutes()`. Nothing is hardcoded, and
//     the pricing law is therefore enforced for the studio by the same test that
//     enforces it everywhere else.
//   • Every DEBIT still happens in `wallet.ts`, once per provider call that
//     actually happened. This module decides whether to START work; it never
//     takes money.
//
// WHAT IT ADDS, which the wallet genuinely does not have: a PROJECT-LEVEL
// budget. The wallet knows the account's balance. It does not know that this
// production was authorised to spend 400 ACUs and has already committed 380 of
// them across six scenes still in flight. Without that, two concurrent renders
// on the same project each check the balance, each see enough, and together
// overspend the authorisation — §25: "Prevent simultaneous jobs from exceeding
// the same budget." The reservation below is what prevents it.
//
// A NOTE ON THE EFFORT LAW. "No ACUs means no AI" — a pass that cannot be paid
// for does not run, and the job WAITS. That is exactly what `reserve` returning
// `insufficient_budget` means here: nothing is charged, no attempt is counted,
// and raising the authorisation continues the production from where it stopped.

import { ACTION_COST_ACU, providerCostGbp } from "@/backend/wallet";
import { priceRenderMinutes, renderCostPerMinuteGbp } from "@/backend/video-jobs";
import { videoRenderAcus, videoCostPerSecondGbp, type VideoProvider } from "@/backend/video-gateway";
import { adminDb, adminConfigured } from "@/backend/firebase-admin";
import { getProject, patchProject, projectFromStored, memBudgetTransaction, type VideoProject, type ProjectBudget } from "@/backend/video-projects";
import { type AnimationMethod, type StudioQuality, isPremiumMethod } from "@/shared/video-timeline";

const PROJECTS = "video_projects";
const useDb = () => Boolean(adminConfigured && adminDb);

// --------------------------------------------------------- the price catalogue
// §25: "Use a versioned provider price catalogue." The version is bumped when the
// SHAPE changes; the VALUES move on their own whenever an admin corrects a
// provider cost, because they are read live from the wallet's table rather than
// copied at import. A snapshot taken now is therefore a true statement about now,
// and it says when it was taken so a stale one is obvious.
export const PRICE_CATALOGUE_VERSION = 1;

/**
 * How much CPU a render burns, as a multiple of the output's own length —
 * PER QUALITY, because it is not one number and treating it as one lost money.
 *
 * THE DEFECT THIS REPLACES, AND IT WAS A REAL LOSS ON EVERY RENDER. The previous
 * value was a single 0.35 whose comment said "how much CPU a scene render burns"
 * and whose evidence was "1080p scene renders complete in roughly a fifth of
 * real time". Those are two different quantities. The earlier figure was WALL
 * time on a box using about 2.8 cores; the thing the price needs is CPU time,
 * which is what a container host actually invoices. Measuring one and spending
 * the other is this repository's oldest defect wearing yet another hat.
 *
 * MEASURED on the build container (ffmpeg 6.1.1), CPU-seconds per finished
 * second of 30fps video, three- and eight-scene productions:
 *
 *     720p   1.13      1080p  2.04      1440p  3.49      2160p  8.83
 *
 * The stored numbers are rounded UP from those, because the comment's own rule
 * is right: a slower machine costs us more and the price must not be set from
 * the fastest case. 480p is not measured — nothing renders at it in this build —
 * so it is set below 720p by the same pixel ratio and is conservative anyway.
 *
 * What the old single value did at £0.03 per processing minute: a 1080p minute
 * was priced as 0.35 CPU-minutes (~£0.011 cost, ~£0.042 charged) while actually
 * burning 2.04 (~£0.061 cost). We were charging less than cost. At 2160p the
 * real figure is 8.83 — the old number under-priced it by twenty-five times.
 * That breaches the owner's pricing law, which is never below 100% margin.
 *
 * Override per deployment with VIDEO_RENDER_REALTIME_FACTOR when a host
 * measures its own; it then applies to every quality, so set it from the worst.
 */
export const RENDER_CPU_FACTOR: Record<StudioQuality, number> = {
  "480p": 0.6,
  "720p": 1.2,
  "1080p": 2.2,
  "1440p": 3.6,
  "2160p": 9.0,
};

/** The quality assumed when a caller does not say. The common case, not the cheapest. */
export const DEFAULT_QUALITY: StudioQuality = "1080p";

/**
 * The deployment-wide override, when set. One number for every quality, so a
 * deployment that sets it should set it from its WORST case rather than its
 * typical one — otherwise 2160p silently subsidises everything else.
 */
const FACTOR_OVERRIDE = Number(process.env.VIDEO_RENDER_REALTIME_FACTOR || 0) || 0;

export function renderCpuFactor(quality: StudioQuality = DEFAULT_QUALITY): number {
  if (FACTOR_OVERRIDE > 0) return FACTOR_OVERRIDE;
  return RENDER_CPU_FACTOR[quality] ?? RENDER_CPU_FACTOR[DEFAULT_QUALITY];
}

/**
 * Kept so nothing that imported the old name breaks, and so the number it
 * reports is the real one for the common case rather than the old fiction.
 */
export const RENDER_REALTIME_FACTOR = renderCpuFactor(DEFAULT_QUALITY);

export type PriceCatalogue = {
  version: number;
  takenAt: string;
  acu: {
    /** One generated image. */
    image: number;
    /** One language-model call (script, storyboard, continuity). */
    llmCall: number;
    /** Narration, per 1,000 characters — the unit ElevenLabs bills in. */
    voicePer1000Chars: number;
    /** Burning captions into the finished video. */
    captionsBurn: number;
    /** Premium generative video, per second, by provider. */
    premiumVideoPerSecond: Record<string, number>;
    /** Rendering, per processing minute. */
    renderPerProcessingMinute: number;
  };
  providerGbp: Record<string, number>;
  renderCostPerMinuteGbp: number;
  note: string;
};

export function priceCatalogue(): PriceCatalogue {
  return {
    version: PRICE_CATALOGUE_VERSION,
    takenAt: new Date().toISOString(),
    acu: {
      image: ACTION_COST_ACU.image,
      llmCall: ACTION_COST_ACU.llm,
      voicePer1000Chars: ACTION_COST_ACU.voice,
      // The existing caption-burn job price, so the studio and the Render Farm
      // cannot quote two different numbers for the same work.
      captionsBurn: priceRenderMinutes(2),
      premiumVideoPerSecond: {
        veo: videoRenderAcus(1, "veo"),
        sora: videoRenderAcus(1, "sora"),
      },
      renderPerProcessingMinute: priceRenderMinutes(1),
    },
    providerGbp: providerCostGbp(),
    renderCostPerMinuteGbp: renderCostPerMinuteGbp(),
    note:
      "Every figure is derived from the live provider-cost table by the owner's pricing law — the higher of 4× provider cost and the minimum that still nets 100% once infrastructure, payment fees and wastage are included. Nothing here is hand-set.",
  };
}

// --------------------------------------------------------------- the estimate
export type SceneCostInput = {
  sceneId: string;
  seconds: number;
  method: AnimationMethod;
  /** Images this scene needs that are NOT already in the library. */
  newImages: number;
  /** Images this scene reuses. Priced at zero and counted as a saving. */
  reusedImages: number;
  /** Characters of narration to synthesise. 0 for a silent scene. */
  narrationChars: number;
  /** Narration already synthesised and cached (same text, voice and model). */
  narrationCached?: boolean;
  /** Which provider a premium scene would use. */
  premiumProvider?: VideoProvider;
  /**
   * The quality this renders at, because CPU cost is four times higher at 2160p
   * than at 1080p. Omitted means the default, never the cheapest — a missing
   * field must not quietly buy the customer a discount.
   */
  quality?: StudioQuality;
};

export type SceneCost = {
  sceneId: string;
  seconds: number;
  method: AnimationMethod;
  premium: boolean;
  imagesAcu: number;
  narrationAcu: number;
  generationAcu: number;
  renderAcu: number;
  totalAcu: number;
  savedAcu: number;
  lines: string[];
};

export type ProductionEstimate = {
  catalogueVersion: number;
  scenes: SceneCost[];
  /** Planning itself costs: the script call, the storyboard call. */
  planningAcu: number;
  /** Assembling the finished video from the rendered scenes. */
  assemblyAcu: number;
  captionsAcu: number;
  totalAcu: number;
  savedByReuseAcu: number;
  totalSeconds: number;
  premiumSeconds: number;
  premiumShare: number;
  /** §25: cost per finished minute. The number that makes the product arguable. */
  acuPerFinishedMinute: number;
  byMethod: Record<string, number>;
  /** Every line of the breakdown, so a customer can see where it came from. */
  explanation: string[];
};

const per1000 = (chars: number) => Math.max(1, Math.ceil(Math.max(0, chars) / 1000));

/**
 * Processing minutes a render of this many seconds of output is expected to burn.
 *
 * The quality is an argument because the cost is four times higher at 2160p than
 * at 1080p, and a price that ignores that is a price that loses money on exactly
 * the renders customers are proudest of.
 */
export function processingMinutes(outputSeconds: number, quality: StudioQuality = DEFAULT_QUALITY): number {
  return (Math.max(0, outputSeconds) * renderCpuFactor(quality)) / 60;
}

/**
 * Cost ONE scene.
 *
 * Reuse is priced at zero and counted as a saving, which is the whole commercial
 * argument of the product. `savedAcu` is what this scene WOULD have cost had
 * nothing been reused — a measured number, not the illustrative percentage the
 * covering document quotes.
 */
export function estimateScene(input: SceneCostInput): SceneCost {
  const seconds = Math.max(0.1, Number(input.seconds) || 0);
  const newImages = Math.max(0, Math.round(Number(input.newImages) || 0));
  const reusedImages = Math.max(0, Math.round(Number(input.reusedImages) || 0));
  const premium = isPremiumMethod(input.method);
  const lines: string[] = [];

  const imagesAcu = newImages * ACTION_COST_ACU.image;
  if (newImages) lines.push(`${newImages} new image(s) × ${ACTION_COST_ACU.image} = ${imagesAcu} ACU`);

  const chars = Math.max(0, Math.round(Number(input.narrationChars) || 0));
  const narrationAcu = chars > 0 && !input.narrationCached ? per1000(chars) * ACTION_COST_ACU.voice : 0;
  if (narrationAcu) lines.push(`narration ${chars} chars → ${per1000(chars)}k × ${ACTION_COST_ACU.voice} = ${narrationAcu} ACU`);
  else if (chars > 0) lines.push(`narration already synthesised — 0 ACU`);

  // Only the premium tier is billed per second of output. Everything cheaper
  // costs images, audio and CPU, which are already counted.
  const generationAcu = premium ? videoRenderAcus(Math.ceil(seconds), input.premiumProvider || "veo") : 0;
  if (generationAcu) lines.push(`premium generation ${Math.ceil(seconds)}s on ${input.premiumProvider || "veo"} = ${generationAcu} ACU`);

  const quality = input.quality || DEFAULT_QUALITY;
  const procMin = processingMinutes(seconds, quality);
  const renderAcu = priceRenderMinutes(procMin);
  lines.push(`render ${seconds.toFixed(2)}s at ${quality} ≈ ${procMin.toFixed(3)} processing min = ${renderAcu} ACU`);

  const savedAcu = reusedImages * ACTION_COST_ACU.image + (chars > 0 && input.narrationCached ? per1000(chars) * ACTION_COST_ACU.voice : 0);
  if (savedAcu) lines.push(`reuse saved ${savedAcu} ACU on this scene`);

  return {
    sceneId: input.sceneId,
    seconds, method: input.method, premium,
    imagesAcu, narrationAcu, generationAcu, renderAcu,
    totalAcu: imagesAcu + narrationAcu + generationAcu + renderAcu,
    savedAcu, lines,
  };
}

export function estimateProduction(input: {
  scenes: SceneCostInput[];
  /** Language-model calls planning has made or will make. */
  planningCalls?: number;
  /** Burn captions into the finished file. */
  burnCaptions?: boolean;
  /** The production's quality, for the assembly and captions passes. */
  quality?: StudioQuality;
}): ProductionEstimate {
  const scenes = (input.scenes || []).map(estimateScene);
  const totalSeconds = scenes.reduce((n, s) => n + s.seconds, 0);
  const premiumSeconds = scenes.filter((s) => s.premium).reduce((n, s) => n + s.seconds, 0);

  const planningCalls = Math.max(0, Math.round(Number(input.planningCalls) || 2));
  const planningAcu = planningCalls * ACTION_COST_ACU.llm;

  // Assembly re-encodes the whole runtime once, at the production's quality.
  const quality = input.quality || DEFAULT_QUALITY;
  const assemblyAcu = priceRenderMinutes(processingMinutes(totalSeconds, quality));
  const captionsAcu = input.burnCaptions ? priceRenderMinutes(processingMinutes(totalSeconds, quality)) : 0;

  const sceneTotal = scenes.reduce((n, s) => n + s.totalAcu, 0);
  const totalAcu = sceneTotal + planningAcu + assemblyAcu + captionsAcu;
  const savedByReuseAcu = scenes.reduce((n, s) => n + s.savedAcu, 0);

  const byMethod: Record<string, number> = {};
  for (const s of scenes) byMethod[s.method] = (byMethod[s.method] || 0) + 1;

  const explanation = [
    `${scenes.length} scene(s) totalling ${totalSeconds.toFixed(1)}s.`,
    `Planning: ${planningCalls} model call(s) × ${ACTION_COST_ACU.llm} = ${planningAcu} ACU.`,
    `Scenes: ${sceneTotal} ACU.`,
    `Assembly: ${assemblyAcu} ACU.`,
    ...(captionsAcu ? [`Burning captions: ${captionsAcu} ACU.`] : []),
    premiumSeconds > 0
      ? `${premiumSeconds.toFixed(1)}s of ${totalSeconds.toFixed(1)}s (${((premiumSeconds / Math.max(1, totalSeconds)) * 100).toFixed(1)}%) uses premium generative video.`
      : `No premium generative video — nothing in this production is billed per second by a third party.`,
    savedByReuseAcu > 0
      ? `Reusing existing assets took ${savedByReuseAcu} ACU off this estimate.`
      : `Nothing was reused on this production, so there is no reuse saving to report.`,
  ];

  return {
    catalogueVersion: PRICE_CATALOGUE_VERSION,
    scenes, planningAcu, assemblyAcu, captionsAcu, totalAcu, savedByReuseAcu,
    totalSeconds, premiumSeconds,
    premiumShare: totalSeconds > 0 ? premiumSeconds / totalSeconds : 0,
    acuPerFinishedMinute: totalSeconds > 0 ? Math.round((totalAcu / (totalSeconds / 60)) * 100) / 100 : 0,
    byMethod, explanation,
  };
}

// ------------------------------------------------------------- the reservation
export type ReserveResult =
  | { ok: true; budget: ProjectBudget; reserved: number }
  | { ok: false; code: "no_project" | "insufficient_budget" | "not_authorised"; error: string; budget?: ProjectBudget; shortfall?: number };

export function committed(b: ProjectBudget): number {
  return b.actualAcu + b.reservedAcu;
}
export function remaining(b: ProjectBudget): number {
  return Math.max(0, b.authorisedAcu - committed(b));
}

/**
 * Hold ACUs against this production's authorisation, ATOMICALLY.
 *
 * The whole point is the read-modify-write being one operation. Two renders
 * starting at the same moment must not both read "380 committed of 400" and both
 * reserve 15 — in Firestore that is a transaction, and in the in-memory fallback
 * it is a synchronous read and write in one tick, which single-threaded Node
 * guarantees cannot interleave.
 *
 * Nothing is charged here. The reservation is a promise about a budget, not a
 * movement of money; `wallet.debitAcus` is still what takes it, once, when a
 * provider call actually happens.
 */
export async function reserve(projectId: string, brandId: string, amountAcu: number): Promise<ReserveResult> {
  const amount = Math.max(0, Math.round(Number(amountAcu) || 0));

  if (useDb()) {
    try {
      const ref = adminDb!.collection(PROJECTS).doc(projectId);
      const out = await adminDb!.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { ok: false as const, code: "no_project" as const, error: "No such production." };
        const p = projectFromStored(snap.data());
        if (!p || p.brandId !== brandId) return { ok: false as const, code: "no_project" as const, error: "No such production." };
        const b = p.budget;
        if (b.authorisedAcu <= 0) {
          return { ok: false as const, code: "not_authorised" as const, error: "This production has no authorised budget yet, so nothing can be spent on it.", budget: b };
        }
        const left = Math.max(0, b.authorisedAcu - (b.actualAcu + b.reservedAcu));
        if (amount > left) {
          return { ok: false as const, code: "insufficient_budget" as const, error: `This step needs ${amount} ACUs and ${left} remain of the ${b.authorisedAcu} authorised for this production. Nothing has been charged and no attempt has been used — raise the authorisation and it continues from here.`, budget: b, shortfall: amount - left };
        }
        const next: ProjectBudget = { ...b, reservedAcu: b.reservedAcu + amount };
        tx.update(ref, { budget: next, updatedAt: new Date().toISOString() });
        return { ok: true as const, budget: next, reserved: amount };
      });
      return out;
    } catch (e) {
      return { ok: false, code: "no_project", error: `The budget could not be read: ${(e as Error).message}` };
    }
  }

  // In-memory fallback. The read, the decision and the write happen inside one
  // synchronous callback — see `memBudgetTransaction`, which exists because an
  // earlier version of this had two awaits in the middle and let three
  // concurrent reservations of 40 all succeed against 100 ACUs.
  const out = memBudgetTransaction<ReserveResult>(projectId, brandId, (b) => {
    if (b.authorisedAcu <= 0) {
      return { budget: null, result: { ok: false, code: "not_authorised", error: "This production has no authorised budget yet, so nothing can be spent on it.", budget: b } };
    }
    const left = Math.max(0, b.authorisedAcu - (b.actualAcu + b.reservedAcu));
    if (amount > left) {
      return { budget: null, result: { ok: false, code: "insufficient_budget", error: `This step needs ${amount} ACUs and ${left} remain of the ${b.authorisedAcu} authorised for this production. Nothing has been charged and no attempt has been used — raise the authorisation and it continues from here.`, budget: b, shortfall: amount - left } };
    }
    const next: ProjectBudget = { ...b, reservedAcu: b.reservedAcu + amount };
    return { budget: next, result: { ok: true, budget: next, reserved: amount } };
  });
  return out ?? { ok: false, code: "no_project", error: "No such production." };
}

/**
 * Turn a reservation into a charge that HAS happened.
 *
 * `spentAcu` is what the wallet actually debited, which may be less than was
 * reserved (a cache hit, a shorter narration than estimated). The difference goes
 * back to the budget rather than staying held — §20: "Record unavoidable provider
 * charges separately from customer-facing credit adjustments."
 */
export async function settle(projectId: string, brandId: string, reservedAcu: number, spentAcu: number, savedAcu = 0): Promise<{ ok: boolean; budget?: ProjectBudget; error?: string }> {
  const held = Math.max(0, Math.round(Number(reservedAcu) || 0));
  const spent = Math.max(0, Math.round(Number(spentAcu) || 0));
  const saved = Math.max(0, Math.round(Number(savedAcu) || 0));
  const apply = (b: ProjectBudget): ProjectBudget => ({
    ...b,
    reservedAcu: Math.max(0, b.reservedAcu - held),
    actualAcu: b.actualAcu + spent,
    savedByReuseAcu: b.savedByReuseAcu + saved,
  });

  if (useDb()) {
    try {
      const ref = adminDb!.collection(PROJECTS).doc(projectId);
      return await adminDb!.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { ok: false, error: "No such production." };
        const p = projectFromStored(snap.data());
        if (!p || p.brandId !== brandId) return { ok: false, error: "No such production." };
        const next = apply(p.budget);
        tx.update(ref, { budget: next, updatedAt: new Date().toISOString() });
        return { ok: true, budget: next };
      });
    } catch (e) {
      return { ok: false, error: `The budget could not be updated: ${(e as Error).message}` };
    }
  }

  // Settling concurrently has the same hazard as reserving concurrently.
  const out = memBudgetTransaction<{ ok: boolean; budget?: ProjectBudget }>(projectId, brandId, (b) => {
    const next = apply(b);
    return { budget: next, result: { ok: true, budget: next } };
  });
  return out ?? { ok: false, error: "No such production." };
}

/**
 * Reverse spend that bought nothing, because WE lost the work.
 *
 * WHEN THIS IS RIGHT, AND IT IS A NARROW CASE. A scene renders, is charged, and
 * its segment file is then lost — the render container died and a different one
 * re-claimed the job, so the scratch disk the segment lived on is gone. The
 * scene has to be rendered again. The customer must not pay twice for one
 * scene: the loss was ours.
 *
 * So the scene's charge is reversed HERE (the production's own ledger) and in
 * the wallet (the actual ACUs), the scene is reset, and it re-renders through
 * the ordinary, already-tested charge path. That is deliberately not a
 * "render this one for free" flag: a flag like that is one bug away from
 * applying to everything, whereas a refund followed by a normal charge is two
 * ordinary movements that any audit can follow.
 *
 * CLAMPED TO WHAT WAS ACTUALLY RECORDED. Refunding more than the production was
 * charged would mint ACUs, which is the failure mode every refund path in this
 * repository has had to be fixed for at least once.
 */
export async function refundSpend(
  projectId: string,
  brandId: string,
  acu: number,
): Promise<{ ok: boolean; refunded: number; budget?: ProjectBudget; error?: string }> {
  const asked = Math.max(0, Math.round(Number(acu) || 0));
  if (asked === 0) return { ok: true, refunded: 0 };

  // Never below zero, and never more than this production has on its ledger.
  const apply = (b: ProjectBudget): { next: ProjectBudget; refunded: number } => {
    const refunded = Math.min(asked, Math.max(0, b.actualAcu));
    return { next: { ...b, actualAcu: b.actualAcu - refunded }, refunded };
  };

  if (useDb()) {
    try {
      const ref = adminDb!.collection(PROJECTS).doc(projectId);
      return await adminDb!.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { ok: false, refunded: 0, error: "No such production." };
        const p = projectFromStored(snap.data());
        if (!p || p.brandId !== brandId) return { ok: false, refunded: 0, error: "No such production." };
        const { next, refunded } = apply(p.budget);
        tx.update(ref, { budget: next, updatedAt: new Date().toISOString() });
        return { ok: true, refunded, budget: next };
      });
    } catch (e) {
      return { ok: false, refunded: 0, error: `The budget could not be updated: ${(e as Error).message}` };
    }
  }

  let refundedOut = 0;
  const out = memBudgetTransaction<{ ok: boolean; refunded: number; budget?: ProjectBudget }>(projectId, brandId, (b) => {
    const { next, refunded } = apply(b);
    refundedOut = refunded;
    return { budget: next, result: { ok: true, refunded, budget: next } };
  });
  return out ?? { ok: false, refunded: refundedOut, error: "No such production." };
}

/**
 * Give a reservation back, unspent.
 *
 * §20: "reservation release" on a failure. A render that reached no provider
 * costs nothing and must leave the budget exactly as it found it.
 */
export async function release(projectId: string, brandId: string, reservedAcu: number): Promise<{ ok: boolean; budget?: ProjectBudget; error?: string }> {
  return settle(projectId, brandId, reservedAcu, 0, 0);
}

/**
 * Raise (or lower) what this production is allowed to spend.
 *
 * Lowering below what is already committed is refused rather than clamped: a
 * budget that silently sits below its own spend is a number that lies in every
 * report that reads it afterwards.
 */
export async function authorise(projectId: string, brandId: string, authorisedAcu: number): Promise<{ ok: boolean; budget?: ProjectBudget; error?: string }> {
  const amount = Math.max(0, Math.round(Number(authorisedAcu) || 0));
  const p = await getProject(projectId, brandId);
  if (!p) return { ok: false, error: "No such production." };
  const c = committed(p.budget);
  if (amount < c) {
    return { ok: false, error: `This production has already committed ${c} ACUs, so it cannot be authorised for only ${amount}. Cancel the work in flight first, or authorise at least ${c}.` };
  }
  const next: ProjectBudget = { ...p.budget, authorisedAcu: amount };
  const res = await patchProject(p.id, brandId, { budget: next });
  return res.ok ? { ok: true, budget: next } : { ok: false, error: res.error };
}

/**
 * Does this estimate fit the authorisation? §25: "If projected costs exceed the
 * authorised amount, pause and request approval."
 */
export function fitsAuthorisation(estimate: ProductionEstimate, budget: ProjectBudget): { fits: boolean; shortfall: number; message: string } {
  const need = estimate.totalAcu;
  const have = remaining(budget);
  if (need <= have) {
    return { fits: true, shortfall: 0, message: `${need} ACU estimated, ${have} available of the ${budget.authorisedAcu} authorised.` };
  }
  return {
    fits: false,
    shortfall: need - have,
    message: `This production is estimated at ${need} ACUs and ${have} remain of the ${budget.authorisedAcu} authorised. It needs ${need - have} more before it can start. Nothing has been charged.`,
  };
}

/**
 * The §37 admin figures for one production, computed rather than asserted.
 * `premiumShare` here is what the routing actually produced — never the 5% the
 * covering document proposes as a target.
 */
export function budgetReport(p: VideoProject, estimate?: ProductionEstimate) {
  const b = p.budget;
  return {
    authorisedAcu: b.authorisedAcu,
    estimatedAcu: b.estimatedAcu,
    reservedAcu: b.reservedAcu,
    actualAcu: b.actualAcu,
    remainingAcu: remaining(b),
    savedByReuseAcu: b.savedByReuseAcu,
    acuPerFinishedMinute: estimate?.acuPerFinishedMinute ?? null,
    premiumShare: estimate?.premiumShare ?? null,
    byMethod: estimate?.byMethod ?? null,
    note: "Reserved ACUs are held against this production only. They are not a charge — the account is debited once per provider call that actually happens, by the wallet.",
  };
}

/**
 * The per-second prices the router needs, from the live table.
 *
 * The router is in `shared/` and must not import the wallet, so this is the
 * bridge. Only the tiers a third party bills per second appear; everything
 * cheaper costs CPU, which the render price already covers.
 */
export function premiumPerSecondAcu(): Partial<Record<AnimationMethod, number>> {
  return {
    PREMIUM_GENERATIVE: videoRenderAcus(1, "veo"),
    // Self-hosted image-to-video costs machine time rather than a provider
    // invoice, so it is priced like a render, not like Veo.
    LOCAL_GENERATIVE: priceRenderMinutes(1 / 60),
  };
}

/** Provider cost per second of premium video, for the margin check. */
export function premiumProviderCostGbp(provider: VideoProvider, seconds: number): number {
  return videoCostPerSecondGbp(provider) * Math.max(0, seconds);
}
