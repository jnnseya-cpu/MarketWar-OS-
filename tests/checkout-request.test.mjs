import { test } from "node:test";
import assert from "node:assert/strict";

// ---------------------------------------------------------------------------
// THE REQUEST WE SEND STRIPE, AND THE JOIN NOBODY WAS HOLDING.
//
// `drive:money` now proves the second half of the money path: a signed invoice
// arrives, the wallet is credited durably, the plan activates, a redelivery
// does not credit twice. It proves nothing about the FIRST half — the checkout
// session we ask Stripe to create — because that needs a live key.
//
// But almost everything that can go wrong in the first half is in the request
// BODY, which needs no key at all to inspect. And one field in it is the single
// most expensive thing on this path to get wrong:
//
//   `createSubscriptionCheckout` stamps the org id on the session and on the
//   subscription. `orgIdFromEvent` reads it back off the webhook event. If
//   those two ever disagree — a renamed metadata key, a stamp dropped from one
//   of the two objects — then the customer pays, Stripe records a green
//   delivery, the webhook verifies the signature, and the credit goes NOWHERE
//   because there is no wallet to find. Charged, and served nothing.
//
// Two files agreeing by luck is not a mechanism, so these tests take the body
// the real builder produces, turn it into the events Stripe would send, and run
// them through the real reader. The join either holds or a test fails.
//
// The fetch stub captures the request and never lets it leave — no key is used
// and nothing is created at Stripe.
// ---------------------------------------------------------------------------

/** Call the real builder with `fetch` intercepted; return the request it made. */
async function captureCheckout(fn) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ id: "cs_test_captured", url: "https://checkout.stripe.com/c/pay/cs_test_captured" }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  const saved = process.env.STRIPE_SECRET_KEY;
  // A TEST KEY, so nothing here could reach live money even if the stub failed.
  process.env.STRIPE_SECRET_KEY = "sk_test_captureonly_000000000000000000";
  try {
    const result = await fn();
    return { result, calls };
  } finally {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved;
  }
}

/** Stripe's form encoding, back into a map, so assertions read like the API docs. */
const fields = (body) => Object.fromEntries(new URLSearchParams(String(body)).entries());

test("the subscription checkout we ask Stripe for is the one we advertise", async () => {
  const { createSubscriptionCheckout } = await import("../src/backend/checkout.ts");
  const { PLANS } = await import("../src/backend/subscription.ts");
  const growth = PLANS.find((p) => p.id === "growth");
  assert.ok(growth, "no growth plan in the price table");

  const { result, calls } = await captureCheckout(() => createSubscriptionCheckout({
    planId: "growth", planName: growth.name, cycle: "monthly", amountGbp: growth.monthlyGbp, orgId: "org-abc",
  }));

  assert.equal(calls.length, 1, "exactly one call to Stripe per checkout");
  assert.equal(calls[0].url, "https://api.stripe.com/v1/checkout/sessions");
  assert.match(calls[0].init.headers.Authorization, /^Bearer sk_test_/, "the key is sent as a bearer token");

  const f = fields(calls[0].init.body);
  assert.equal(f.mode, "subscription", "a plan must be a SUBSCRIPTION, not a one-off payment");
  assert.equal(f["line_items[0][price_data][recurring][interval]"], "month");
  assert.equal(f["line_items[0][price_data][currency]"], "gbp");
  // THE AMOUNT COMES FROM THE PRICE TABLE, in pence. A plan sold at the wrong
  // number is the one defect on this path that nobody reports as a bug.
  assert.equal(f["line_items[0][price_data][unit_amount]"], String(growth.monthlyGbp * 100),
    `Growth is £${growth.monthlyGbp} in the table; the checkout asked for ${f["line_items[0][price_data][unit_amount]"]} pence`);
  assert.equal(f["line_items[0][quantity]"], "1");
  // A buyer must land somewhere that knows what happened, and a cancel must not
  // dump them on a dead end.
  assert.match(f.success_url, /subscribed=growth/);
  assert.match(f.cancel_url, /choose-plan/);
  assert.ok(result.ok && result.url?.startsWith("https://"), `no checkout URL returned: ${JSON.stringify(result).slice(0, 200)}`);
});

test("THE ORG ID WE STAMP IS THE ORG ID THE WEBHOOK FINDS — both event shapes", async () => {
  const { createSubscriptionCheckout } = await import("../src/backend/checkout.ts");
  const { orgIdFromEvent } = await import("../src/backend/stripe-billing.ts");
  const ORG = "org-join-7f3";

  const { calls } = await captureCheckout(() => createSubscriptionCheckout({
    planId: "growth", planName: "Growth", cycle: "monthly", amountGbp: 49, orgId: ORG,
  }));
  const f = fields(calls[0].init.body);

  // 1. `checkout.session.completed` — the session object, as Stripe returns it
  //    built from what we posted.
  const session = {
    id: "evt_1", type: "checkout.session.completed",
    data: { object: {
      client_reference_id: f.client_reference_id,
      metadata: { orgId: f["metadata[orgId]"], marketwar_org_id: f["metadata[marketwar_org_id]"], planId: f["metadata[planId]"] },
    } },
  };
  assert.equal(orgIdFromEvent(session), ORG,
    "the webhook cannot find the org on the session it created — a customer would pay and be credited nothing");

  // EACH STAMP INDEPENDENTLY SUFFICIENT, because that is what the builder
  // claims: "stamp the id three ways so both the initial session event and
  // every recurring invoice can find it". A mutation sweep showed why asserting
  // the whole object is not enough — renaming `metadata[orgId]` SURVIVED, since
  // `client_reference_id` is read first and covered for it. Redundancy that is
  // only ever exercised together is not redundancy; it is one working path and
  // two unknowns.
  const ways = {
    client_reference_id: { client_reference_id: f.client_reference_id },
    "metadata.orgId": { metadata: { orgId: f["metadata[orgId]"] } },
    "metadata.marketwar_org_id": { metadata: { marketwar_org_id: f["metadata[marketwar_org_id]"] } },
  };
  for (const [name, object] of Object.entries(ways)) {
    assert.equal(orgIdFromEvent({ id: "evt_x", type: "checkout.session.completed", data: { object } }), ORG,
      `${name} alone does not identify the wallet, so the three stamps are not three ways — they are one`);
  }

  // 2. `invoice.paid` — EVERY MONTH AFTER THE FIRST, and it carries none of the
  //    session's fields. Stripe nests the subscription's own metadata, which is
  //    why the builder stamps `subscription_data[metadata][...]` as well. A
  //    stamp on the session alone would credit month one and silently stop.
  const invoice = {
    id: "evt_2", type: "invoice.paid",
    data: { object: {
      amount_paid: 4900, currency: "gbp", subscription: "sub_1",
      subscription_details: { metadata: {
        orgId: f["subscription_data[metadata][orgId]"],
        marketwar_org_id: f["subscription_data[metadata][marketwar_org_id]"],
        planId: f["subscription_data[metadata][planId]"],
      } },
    } },
  };
  assert.equal(orgIdFromEvent(invoice), ORG,
    "the recurring invoice carries no org the webhook can find — month two would credit nobody");

  // And the plan and cycle survive the same round trip, because they decide the
  // allowance (§174: 20% of the price paid) and the price protection (§175).
  const { handleStripeEvent } = await import("../src/backend/stripe-billing.ts");
  const outcome = handleStripeEvent(invoice);
  assert.equal(outcome.planId, "growth", "the invoice does not say which plan was paid for");
  assert.equal(outcome.cycle, "monthly", "the invoice does not say which cycle was paid for — the price lock reads this");
});

test("the annual cycle is a year, stamped as annual, at the annual price", async () => {
  const { createSubscriptionCheckout } = await import("../src/backend/checkout.ts");
  const { orgIdFromEvent } = await import("../src/backend/stripe-billing.ts");

  const { calls } = await captureCheckout(() => createSubscriptionCheckout({
    planId: "growth", planName: "Growth", cycle: "annual", amountGbp: 411.6, orgId: "org-annual",
  }));
  const f = fields(calls[0].init.body);
  assert.equal(f["line_items[0][price_data][recurring][interval]"], "year",
    "an annual plan billed monthly charges twelve times what the customer agreed");
  assert.equal(f["metadata[cycle]"], "annual");
  assert.equal(f["subscription_data[metadata][cycle]"], "annual");
  assert.equal(f["line_items[0][price_data][unit_amount]"], "41160", "the annual amount is passed through in pence");

  const invoice = {
    id: "evt_3", type: "invoice.paid",
    data: { object: { amount_paid: 41160, currency: "gbp", subscription: "sub_y", subscription_details: { metadata: {
      orgId: f["subscription_data[metadata][orgId]"], planId: f["subscription_data[metadata][planId]"], cycle: f["subscription_data[metadata][cycle]"],
    } } } },
  };
  assert.equal(orgIdFromEvent(invoice), "org-annual");
});

test("with no Stripe key the buy button says so instead of going nowhere", async () => {
  const { createSubscriptionCheckout } = await import("../src/backend/checkout.ts");
  const saved = process.env.STRIPE_SECRET_KEY;
  const realFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async (...a) => { called = true; return realFetch(...a); };
  try {
    delete process.env.STRIPE_SECRET_KEY;
    const r = await createSubscriptionCheckout({ planId: "growth", planName: "Growth", cycle: "monthly", amountGbp: 49, orgId: "org-demo" });
    assert.equal(called, false, "it called Stripe with no key");
    assert.equal(r.mode, "demo", "an unconfigured deployment must not claim a live checkout");
    assert.ok(r.url && !r.url.includes("checkout.stripe.com"), "a demo link must not point at Stripe");
    assert.match(r.note, /STRIPE_SECRET_KEY/, "the note must name what to set");
    // THE WORST OUTCOME OF ALL, named: 200 with no URL. A button that goes
    // nowhere and says nothing is how a willing buyer walks away.
    assert.ok(r.url, "a result with no URL and no error is a dead buy button");
  } finally {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved;
  }
});

test("a free plan is never sent to a payment page", async () => {
  const { createSubscriptionCheckout } = await import("../src/backend/checkout.ts");
  const r = await createSubscriptionCheckout({ planId: "free", planName: "Free", cycle: "monthly", amountGbp: 0, orgId: "org-free" });
  assert.equal(r.ok, false, "a £0 plan produced a checkout");
  assert.match(String(r.error), /amount must be > 0/);
});
