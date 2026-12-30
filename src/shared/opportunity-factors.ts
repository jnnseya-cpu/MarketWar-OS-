// THE TEN FACTORS OF A SEARCH OPPORTUNITY SCORE, IN ONE PLACE.
//
// WHAT WAS BROKEN (§232). These ten were written out FOUR times: the
// `OpportunityInputs` type, the `positives`/`negatives` objects inside
// `opportunityScore`, the `SCORE_FIELDS` list the dashboard renders, and — the one
// that actually bit — the literal `10` in `supplied / 10`.
//
// The confidence figure is "how many of the inputs did you actually give me",
// which is a GOOD design: it is the honest answer to "is this score worth
// anything". But it was computed as `Object.values(inp).filter(isFinite).length`
// over the CALLER'S object rather than over the factors that exist, and divided by
// a typed 10 with no clamp. `/api/search-dominance` passes `body.inputs` straight
// in, so ten real factors plus eight unknown keys MEASURED 180% CONFIDENCE.
//
// That is the same defect as §231's security page: counted correctly, over the
// wrong set. And the same defect as §151's "32 checks" against a code that said
// 31: a number typed where it should be derived. This file is the derivation.
//
// It lives in `shared/` because BOTH sides need it and the layer rules are right:
// a dashboard page may not import `@/backend/*`, so a list the page and the scorer
// must agree on cannot live in the backend module. One source, both sides, no
// drift.

/** A positive factor raises the score; a negative one (higher = worse) lowers it. */
export type OpportunityFactorKind = "positive" | "negative";

export type OpportunityFactor = {
  /** The key as it appears on `OpportunityInputs` and in the POST body. */
  key: string;
  /** What a person calls it, used by the scorer's drivers AND the page's labels. */
  label: string;
  kind: OpportunityFactorKind;
};

/**
 * THE source of truth. Adding a factor here adds it to the score, to the
 * confidence denominator and to the dashboard form in one edit — which is the
 * whole point, because the previous arrangement needed four and silently
 * produced a confidence over 100% if you forgot one.
 */
/**
 * Declared `as const` and WITHOUT a widening annotation, so `key` keeps its literal
 * type and `OpportunityFactorKey` below is a real union of the ten rather than
 * `string`. Annotating this `readonly OpportunityFactor[]` is what the first cut of
 * §232 did, and it quietly cost the type checking it was meant to preserve: the
 * ten fields became untyped index lookups. `FACTORS_ARE_WELL_FORMED` keeps the
 * shape honest in place of the annotation.
 */
export const OPPORTUNITY_FACTORS = Object.freeze([
  { key: "demand", label: "Search demand", kind: "positive" },
  { key: "purchaseIntent", label: "Purchase intent", kind: "positive" },
  { key: "conversionProbability", label: "Conversion probability", kind: "positive" },
  { key: "lifetimeValue", label: "Lifetime value", kind: "positive" },
  { key: "rankingFeasibility", label: "Ranking feasibility", kind: "positive" },
  { key: "authorityPotential", label: "Authority potential", kind: "positive" },
  { key: "strategicImportance", label: "Strategic importance", kind: "positive" },
  { key: "competition", label: "Competition", kind: "negative" },
  { key: "cost", label: "Cost", kind: "negative" },
  { key: "timeToImpact", label: "Time to impact", kind: "negative" },
] as const);

/** A compile-time check that the frozen literal still satisfies the shape. */
const FACTORS_ARE_WELL_FORMED: readonly OpportunityFactor[] = OPPORTUNITY_FACTORS;
void FACTORS_ARE_WELL_FORMED;

/** The ten keys as a union type, derived — never typed out a second time. */
export type OpportunityFactorKey = (typeof OPPORTUNITY_FACTORS)[number]["key"];

/**
 * The scorer's input shape, DERIVED from the factor list.
 *
 * This is what makes the single source of truth real rather than decorative: add a
 * factor to the list above and this type gains the field, the score counts it, the
 * confidence denominator grows and the dashboard renders a box for it — one edit.
 * Every field is optional because a caller who has not measured something should
 * say nothing rather than send a zero, and `confidence` is what reports how much
 * was actually supplied.
 */
export type OpportunityFactorInputs = Partial<Record<OpportunityFactorKey, number>>;

/** The keys, for the one job that needs them without the labels. */
export const OPPORTUNITY_FACTOR_KEYS: readonly string[] =
  Object.freeze(OPPORTUNITY_FACTORS.map((f) => f.key));

/**
 * How many of the factors the caller actually supplied a usable number for.
 *
 * Counts over the FACTORS, never over the caller's object — an unknown key is not
 * evidence, and counting it is how a score claimed more confidence than it could
 * possibly have. Returns both halves so the caller can say "6 of 10" rather than
 * only a percentage, because "60%" and "6 of 10" answer different questions.
 */
export function suppliedFactors(input: Record<string, unknown> | null | undefined): {
  supplied: number;
  total: number;
  missing: string[];
} {
  const total = OPPORTUNITY_FACTORS.length;
  if (!input || typeof input !== "object") return { supplied: 0, total, missing: OPPORTUNITY_FACTORS.map((f) => f.label) };
  const missing: string[] = [];
  let supplied = 0;
  for (const f of OPPORTUNITY_FACTORS) {
    const v = (input as Record<string, unknown>)[f.key];
    if (typeof v === "number" && Number.isFinite(v)) supplied += 1;
    else missing.push(f.label);
  }
  return { supplied, total, missing };
}

/**
 * Confidence as a whole percentage, 0–100 and never outside it.
 *
 * The clamp is belt-and-braces: with the count taken over the factor list it
 * cannot exceed the total. It stays because the figure is shown to a customer
 * beside a number they may spend money on, and the previous version had no clamp
 * at all — which is precisely why 180% reached the response.
 */
export function factorConfidence(input: Record<string, unknown> | null | undefined): number {
  const { supplied, total } = suppliedFactors(input);
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((supplied / total) * 100)));
}
