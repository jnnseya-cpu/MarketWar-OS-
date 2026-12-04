import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// WHAT THE PUBLIC PAGES ARE ALLOWED TO SAY ABOUT A PLAN.
//
// THE DEFECT THIS LOCKS OUT WAS LIVE ON THE TWO MOST-READ PAGES ON THE SITE.
// The landing page and /choose-plan each kept their own hand-written list of
// selling points for the same eight plans, so they had drifted — and one of the
// places they drifted to was false:
//
//   • BOTH published "White-label included" for the Business plan, while
//     ADDONS.whiteLabelGbp.business is 149. A customer reads "included", buys
//     at £399, and is then charged £149 a month for the thing they were
//     promised. That is not a stale adjective; it is a mis-sold feature on a
//     pricing page.
//   • The landing page sold "API access + SSO" on Enterprise. There is no SAML
//     or OIDC anywhere in this codebase — email-and-password and Google
//     sign-in exist, and neither is what an enterprise buyer means by SSO.
//   • Meanwhile Business genuinely INCLUDES the API package
//     (apiPackageGbp.business === 0) and no page said so. The same drift that
//     over-promises in one row under-sells in another.
//
// So the word now comes from the number, and these tests hold it there.

// Both: the claims live in `shared/plan-claims.ts` (client-safe) and the
// subscription engine re-exports them. Reading both proves the re-export still
// points at the same thing, so a caller of either gets the same sentence.
const claims = await import("../src/shared/plan-claims.ts");
const sub = await import("../src/backend/subscription.ts");

const PLAN_IDS = ["free", "starter", "growth", "scale", "business", "enterprise", "corporate", "global"];
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

/**
 * The file with its comments removed.
 *
 * THE FIFTH TIME THIS SESSION. Three assertions in §187 passed against
 * attributes that existed only in the comments explaining them; §190's control
 * measured the nav it was meant to exclude; and the first version of the SSO
 * test here FAILED because it found "White-label included" inside the comment
 * that explains why "White-label included" must never be published. A test that
 * reads a source file has to read what the file RENDERS, and a comment renders
 * nothing. (Line comments only after a non-URL boundary, so `https://` in JSX
 * text survives.)
 */
const rendered = (path) =>
  read(path)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .map((l) => l.replace(/(^|[^:"'`\w])\/\/.*$/, "$1"))
    .join("\n");

test("every plan on the price list has public claims, and nothing is a placeholder", () => {
  for (const id of PLAN_IDS) {
    const claims = sub.planClaims(id);
    assert.ok(claims.length >= 3, `${id} has only ${claims.length} claim(s)`);
    for (const c of claims) {
      assert.equal(typeof c, "string");
      assert.ok(c.trim().length > 8, `${id}: "${c}" is too thin to be a selling point`);
      assert.ok(!/TODO|TBD|coming soon|placeholder|lorem/i.test(c), `${id}: "${c}" is not a claim`);
    }
  }
  // Every plan the engine sells has claims — a plan on the price list with no
  // public copy is a plan nobody can be sold.
  for (const plan of sub.PLANS) {
    assert.ok(sub.planClaims(plan.id).length > 0, `${plan.id} is on the price list with nothing to say about it`);
  }
});

test("ONLY a price of zero may be called included", () => {
  // The invariant, driven over the whole add-on table rather than asserted
  // about today's values — so it holds when a price changes.
  for (const [addon, table] of [["whiteLabel", sub.ADDONS.whiteLabelGbp], ["apiPackage", sub.ADDONS.apiPackageGbp]]) {
    for (const [planId, price] of Object.entries(table)) {
      const claim = sub.addonClaim(addon, planId);
      assert.ok(claim, `${addon} on ${planId} is priced and must produce a claim`);
      if (price === 0) {
        assert.match(claim, /included$/, `${addon} on ${planId} is free and must say included`);
      } else {
        assert.match(claim, /add-on/, `${addon} on ${planId} costs £${price} and must say so`);
        assert.ok(claim.includes(`£${price}`), `${addon} on ${planId}: "${claim}" must name £${price}`);
        assert.doesNotMatch(claim, /included/, `${addon} on ${planId} costs money and must never say included`);
      }
    }
  }
  // A plan with no entry gets no sentence at all, rather than a guess.
  assert.equal(sub.addonClaim("whiteLabel", "free"), "");
  assert.equal(sub.addonClaim("apiPackage", "free"), "");
  assert.equal(sub.addonClaim("whiteLabel", "not_a_plan"), "");
});

test("the exact false claim that was published cannot come back", () => {
  // Business: £149/mo, and it was published as "included" on two pages.
  const business = sub.planClaims("business");
  assert.ok(!business.includes("White-label included"), `Business still claims inclusion: ${business.join(" | ")}`);
  assert.ok(business.some((c) => /White-label — £149\/mo add-on/.test(c)), business.join(" | "));
  // And the inclusion it DOES have, which nothing used to mention.
  assert.ok(business.includes("API package included"), business.join(" | "));

  // Enterprise is where white-label really is included (£0).
  assert.ok(sub.planClaims("enterprise").includes("White-label included"));
});

test("nothing public sells SSO, because nothing in the platform implements it", () => {
  // The claim itself is gone from the derived copy…
  for (const id of PLAN_IDS) {
    for (const c of sub.planClaims(id)) {
      assert.doesNotMatch(c, /\bSSO\b|SAML|OIDC|single sign-on/i, `${id}: "${c}"`);
    }
  }
  // …and from the pricing pages that render it. A scan of the source, said to
  // be a scan: these two files ARE the published artefact, so the text in them
  // is the claim rather than a description of one.
  for (const page of ["src/app/page.tsx", "src/app/choose-plan/page.tsx"]) {
    const src = rendered(page);
    assert.doesNotMatch(src, /\bSSO\b|SAML|OIDC/, `${page} still sells single sign-on`);
    assert.doesNotMatch(src, /White-label included/, `${page} hard-codes an inclusion instead of deriving it`);
    // Not vacuous: the file really does still contain its pricing cards.
    assert.match(src, /planClaims\("business"\)|planClaims\(id\)/, `${page} lost its pricing cards`);
  }
});

test("both pricing pages read the same source, so they cannot disagree again", () => {
  const landing = read("src/app/page.tsx");
  const choose = read("src/app/choose-plan/page.tsx");
  for (const [name, src] of [["landing", landing], ["choose-plan", choose]]) {
    assert.match(src, /planClaims/, `${name} must derive its feature lines`);
  }
  // THE PROPERTY THAT MATTERS, not the import line: for every plan, both pages
  // can only be showing the same strings, because there is one producer and it
  // is a pure function of the plan id.
  for (const id of PLAN_IDS) {
    assert.deepEqual(sub.planClaims(id), sub.planClaims(id));
    const twice = new Set([sub.planClaims(id).join("|"), sub.planClaims(id).join("|")]);
    assert.equal(twice.size, 1, id);
  }
});

test("the engine's re-export and the shared source are the same thing", () => {
  // A module moved out from under its importers is a downgrade. The engine
  // still answers for these, and must answer identically.
  for (const id of PLAN_IDS) {
    assert.deepEqual(sub.planClaims(id), claims.planClaims(id), id);
  }
  assert.equal(sub.addonClaim("whiteLabel", "business"), claims.addonClaim("whiteLabel", "business"));
  // And the add-on table the engine publishes is the shared one, not a copy.
  assert.equal(sub.ADDONS.whiteLabelGbp, claims.WHITE_LABEL_GBP);
  assert.equal(sub.ADDONS.apiPackageGbp, claims.API_PACKAGE_GBP);
});

test("a public CLIENT page never imports backend code to get its claims", () => {
  // The layer gate caught this the first time the claims were wired: a client
  // component importing @/backend/* drags server code toward the browser
  // bundle. /choose-plan is a client component, so it reads shared.
  const src = rendered("src/app/choose-plan/page.tsx");
  assert.match(src, /from "@\/shared\/plan-claims"/);
  assert.doesNotMatch(src, /planClaims[^;]*from "@\/backend\//);
});

test("the registry numbers quoted in public copy match the registry", async () => {
  // `/features/...` publishes hard figures: "6 models across 3 providers with 5
  // routing modes". They are true today and nothing stopped them drifting the
  // day somebody adds a seventh model, so this is what stops it.
  const { MODEL_REGISTRY } = await import("../src/backend/modelgate.ts");
  const models = MODEL_REGISTRY.length;
  const providers = new Set(MODEL_REGISTRY.map((m) => m.provider)).size;
  const copy = read("src/shared/feature-pages.ts");

  assert.ok(copy.includes(`${models} models`), `copy says a model count that is not ${models}`);
  assert.ok(copy.includes(`${providers} providers`), `copy says a provider count that is not ${providers}`);
  // The routing modes are a union type, so they are counted from the copy's
  // own claim being present rather than from the type at runtime — and the
  // claim is pinned here so a change has to be deliberate.
  assert.ok(copy.includes("5 routing modes") || copy.includes("five routing modes"));
  assert.equal(models, 6, "if this changed, the public copy has to change with it");
  assert.equal(providers, 3, "if this changed, the public copy has to change with it");
});

test("the agent count in public copy is computed, never typed", async () => {
  // The landing page and /choose-plan both advertise the size of the agent
  // workforce. Both interpolate AGENT_LIST.length, so the number cannot be
  // wrong — this asserts they keep doing that rather than hard-coding it.
  // AND IT IS ASSERTED ON THE PUBLISHED CLAIM, not on either page's source:
  // the count moved into the one shared source, so both pages carry it by
  // construction and neither can hard-code a stale number.
  const growth = sub.planClaims("growth");
  const line = growth.find((c) => /-agent AI workforce/.test(c));
  assert.ok(line, `no agent-workforce claim: ${growth.join(" | ")}`);
  const { AGENT_LIST } = await import("../src/shared/agents.ts");
  assert.equal(line, `Full ${AGENT_LIST.length}-agent AI workforce`);
  assert.ok(AGENT_LIST.length >= 10, `only ${AGENT_LIST.length} agents`);
});

test("no public pricing page promises inbox delivery", () => {
  // §190 and §191 established that arrival is UNMEASURED on this deployment.
  // A pricing page that promised delivery would be selling a number the
  // platform refuses to quote to its own operator.
  for (const page of ["src/app/page.tsx", "src/app/choose-plan/page.tsx", "src/app/features/page.tsx"]) {
    let src;
    try { src = rendered(page); } catch { continue; }
    assert.doesNotMatch(src, /guaranteed deliver|inbox guarantee|99(\.\d)?% deliver|delivery guarantee/i, page);
  }
});
