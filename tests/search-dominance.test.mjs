import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// §232 — THE OPPORTUNITY SCORE, WHICH HAD NO TESTS AND REPORTED 180% CONFIDENCE.
//
// Two scorers in this repo are both called `opportunityScore`. The one in
// `@/shared/trend-score` is well covered by trend-intelligence.test.mjs. The one
// in `@/backend/search-dominance` — reachable at POST /api/search-dominance with
// action "score", and rendered on /dashboard/search-dominance — had NOTHING, and
// that is how the defect below survived.
//
// It was found by `check:producers`: six of this scorer's inputs were read with no
// producer anywhere, which is what sent me to read it.
//
// The confidence figure is a GOOD idea — "how much of this did you actually tell
// me" is the honest answer to "is this score worth anything". It was computed over
// the wrong set: `Object.values(inp).filter(isFinite).length / 10`, counting every
// numeric key the CALLER sent, divided by a typed 10, with no clamp. The route
// passes `body.inputs` straight in.
// ---------------------------------------------------------------------------

const ALL_TEN = {
  demand: 80, purchaseIntent: 80, conversionProbability: 80, lifetimeValue: 80,
  rankingFeasibility: 80, authorityPotential: 80, strategicImportance: 80,
  competition: 20, cost: 20, timeToImpact: 20,
};

test("confidence is counted over the factors, not over what the caller sent", async () => {
  const { opportunityScore } = await import("@/backend/search-dominance");

  assert.equal(opportunityScore(ALL_TEN).confidence, 100, "ten of ten is 100%");
  assert.equal(opportunityScore({}).confidence, 0, "nothing supplied is 0%, not 100%");

  // THE DEFECT, MEASURED: ten real factors plus eight unknown keys returned 180%.
  const padded = { ...ALL_TEN };
  for (let i = 0; i < 8; i += 1) padded[`whatever${i}`] = 99;
  const r = opportunityScore(padded);
  assert.equal(r.confidence, 100, "unknown keys are not evidence and must not raise confidence");
  assert.equal(r.score, opportunityScore(ALL_TEN).score, "unknown keys must not move the score either");
  assert.equal(r.drivers.length, 10, "and must not appear as drivers");
});

test("confidence can never leave 0–100, whatever is posted", async () => {
  const { opportunityScore } = await import("@/backend/search-dominance");
  const hostile = [
    { ...ALL_TEN, ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 1])) },
    { demand: Number.NaN, cost: Number.POSITIVE_INFINITY },
    { demand: "80", cost: null, competition: undefined },
    {},
  ];
  for (const input of hostile) {
    const c = opportunityScore(input).confidence;
    assert.ok(Number.isInteger(c) && c >= 0 && c <= 100, `confidence ${c} is outside 0–100`);
  }
  // A string is not a measurement, however numeric it looks on the wire.
  assert.equal(opportunityScore({ demand: "80" }).confidence, 0);
});

test("a partly answered form reports how much of it was answered", async () => {
  const { opportunityScore } = await import("@/backend/search-dominance");
  const { suppliedFactors } = await import("@/shared/opportunity-factors");
  const five = { demand: 90, purchaseIntent: 90, competition: 10, cost: 10, timeToImpact: 10 };
  assert.equal(opportunityScore(five).confidence, 50, "five of ten is 50%");
  const s = suppliedFactors(five);
  assert.equal(s.supplied, 5);
  assert.equal(s.total, 10);
  // Naming what is missing is the difference between a low score and an unanswered
  // question — the customer can act on one and not the other.
  assert.deepEqual(s.missing, [
    "Conversion probability", "Lifetime value", "Ranking feasibility",
    "Authority potential", "Strategic importance",
  ]);
});

test("a missing factor scores the neutral midpoint, not zero", async () => {
  const { opportunityScore } = await import("@/backend/search-dominance");
  // An unanswered question must not read as a bad answer — otherwise an empty form
  // reports a terrible opportunity rather than an unmeasured one, and `confidence`
  // is the field that carries that distinction.
  const empty = opportunityScore({});
  assert.ok(empty.drivers.every((d) => d.value === 50), "every driver sits at the midpoint");
  assert.ok(empty.score > 0, "an unmeasured opportunity is not a zero-scored one");
  assert.equal(empty.confidence, 0, "and confidence says plainly that nothing was measured");
});

test("the factor list is the single source of truth for every place the ten appear", async () => {
  const { OPPORTUNITY_FACTORS, OPPORTUNITY_FACTOR_KEYS } = await import("@/shared/opportunity-factors");
  const { opportunityScore } = await import("@/backend/search-dominance");

  // 1. The scorer's drivers ARE the factors, in order, with their labels.
  const drivers = opportunityScore(ALL_TEN).drivers;
  assert.deepEqual(drivers.map((d) => d.label), OPPORTUNITY_FACTORS.map((f) => f.label));
  assert.deepEqual(drivers.map((d) => d.kind), OPPORTUNITY_FACTORS.map((f) => f.kind));

  // 2. The confidence denominator IS the factor count — the literal `10` that
  //    caused this is gone and must not come back.
  const scorer = readFileSync("src/backend/search-dominance.ts", "utf8");
  assert.doesNotMatch(scorer, /supplied\s*\/\s*10/,
    "the confidence denominator must be derived from the factor list, never typed");

  // 3. The dashboard renders THAT list, not a copy of it. Four hand-written copies
  //    of the same ten is what this section removed.
  const page = readFileSync("src/app/dashboard/search-dominance/page.tsx", "utf8");
  assert.match(page, /OPPORTUNITY_FACTORS\.map/, "the form must render the shared factor list");
  assert.doesNotMatch(page, /SCORE_FIELDS/, "the page's private copy of the ten must stay deleted");
  for (const key of OPPORTUNITY_FACTOR_KEYS) {
    assert.doesNotMatch(page, new RegExp(`key:\\s*"${key}"`),
      `the page must not re-declare the factor "${key}"`);
  }
});

test("adding a factor flows everywhere at once", async () => {
  const { OPPORTUNITY_FACTORS, suppliedFactors, factorConfidence } =
    await import("@/shared/opportunity-factors");
  // The property this buys: confidence is a proportion of whatever the list holds,
  // so an eleventh factor cannot push it past 100% the way the typed 10 did.
  assert.equal(OPPORTUNITY_FACTORS.length, suppliedFactors(ALL_TEN).total);
  const everyKey = Object.fromEntries(OPPORTUNITY_FACTORS.map((f) => [f.key, 50]));
  assert.equal(factorConfidence(everyKey), 100);
  // And the list is frozen, so nothing can mutate the denominator at runtime.
  assert.ok(Object.isFrozen(OPPORTUNITY_FACTORS));
  assert.throws(() => { OPPORTUNITY_FACTORS.push({ key: "x", label: "X", kind: "positive" }); });
});
