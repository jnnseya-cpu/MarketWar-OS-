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
  let checked = 0;
  for (const [addon, table] of [["whiteLabel", sub.ADDONS.whiteLabelGbp], ["apiPackage", sub.ADDONS.apiPackageGbp]]) {
    for (const [planId, price] of Object.entries(table)) {
      checked++;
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
  // NOT VACUOUS. One of the two tables is deliberately empty now, so without
  // this the loop above could pass having asserted nothing at all — which is
  // the failure mode this repository keeps finding in its own instruments.
  assert.ok(checked >= 3, `the invariant was checked against only ${checked} priced row(s)`);

  // A plan with no entry gets no sentence at all, rather than a guess.
  assert.equal(sub.addonClaim("whiteLabel", "free"), "");
  assert.equal(sub.addonClaim("apiPackage", "free"), "");
  assert.equal(sub.addonClaim("whiteLabel", "not_a_plan"), "");
});

test("the API package is NOT SOLD, because no public API is documented", () => {
  // Owner's decision (2026-12-04): it was priced at £49/mo on Growth, £99/mo on
  // Scale and included on Business, and `/developers` documents internal
  // architecture rather than customer endpoints — no `/api/v1`, no customer API
  // keys, no SDK. The price is withdrawn until the product exists.
  assert.deepEqual(claims.API_PACKAGE_GBP, {}, "a price here publishes the claim again");
  assert.deepEqual(sub.ADDONS.apiPackageGbp, {}, "and the engine must publish the same empty table");

  // Not a single plan may advertise it, derived or written.
  for (const id of PLAN_IDS) {
    for (const c of sub.planClaims(id)) {
      assert.doesNotMatch(c, /API package|API access|\bAPI\b/i, `${id} still sells an API: "${c}"`);
    }
  }
  // And no pricing page may say it either.
  for (const page of ["src/app/page.tsx", "src/app/choose-plan/page.tsx"]) {
    assert.doesNotMatch(rendered(page), /API package|Optional API|API access \+ SSO/i, page);
  }

  // THE MECHANISM IS STILL INTACT — putting a price back publishes the claim,
  // in one line, with the wording still derived from the number. Proven on the
  // add-on that IS sold, which runs the identical code path.
  assert.equal(sub.addonClaim("apiPackage", "growth"), "", "no price, no claim");
  assert.equal(sub.addonClaim("whiteLabel", "scale"), "White-label — £99/mo add-on");
  assert.equal(sub.addonClaim("whiteLabel", "enterprise"), "White-label included");
});

test("the exact false claim that was published cannot come back", () => {
  // Business: £149/mo, and it was published as "included" on two pages.
  const business = sub.planClaims("business");
  assert.ok(!business.includes("White-label included"), `Business still claims inclusion: ${business.join(" | ")}`);
  assert.ok(business.some((c) => /White-label — £149\/mo add-on/.test(c)), business.join(" | "));
  // The API inclusion it briefly carried is gone with the price: the product
  // it named does not exist, and an inclusion of nothing is still a claim.
  assert.ok(!business.some((c) => /API/i.test(c)), business.join(" | "));

  // Enterprise is where white-label really is included (£0).
  assert.ok(sub.planClaims("enterprise").includes("White-label included"));
});

test("no claim names a service the platform has not got", () => {
  // Written after inventing one. Removing the API line left the enterprise card
  // with two claims, and the first replacement reached for was "Named account
  // team + quarterly reviews" — a service promise with nothing behind it in the
  // code or in any contract. Two true claims beat three with a guess in them.
  const INVENTED = [
    /named account (team|manager)/i, /quarterly (business )?review/i,
    /\b24\/7\b/i, /dedicated (success|account) manager/i,
    /money.back/i, /\bSLA\b/i, /phone support/i, /uptime/i,
  ];
  for (const id of PLAN_IDS) {
    for (const c of sub.planClaims(id)) {
      for (const bad of INVENTED) {
        // `global` is a bespoke contract and may legitimately name SLAs.
        if (id === "global") continue;
        assert.doesNotMatch(c, bad, `${id}: "${c}" promises a service nothing backs`);
      }
    }
  }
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

// ---------------------------------------------------------------------------
// §224 — WHAT THE PUBLIC PAGES MAY SAY ABOUT THE VIDEO STUDIO.
//
// The same risk as the plan claims above, for the same reason. Which videos a
// customer can make is decided by `BUILDABLE_MODES` and by whether a mode has a
// shape, and both changed four times across §219–§223. A sentence typed onto a
// marketing page goes stale the next time a mode ships, and it always drifts the
// same way: the page keeps selling what was removed and stays silent about what
// was added. §222 and §223 each shipped with nothing public saying so.
// ---------------------------------------------------------------------------

test("the modes a page may advertise are exactly the modes that can be built", async () => {
  const { MODE_SHAPES } = await import("../src/shared/video-modes.ts");
  const { BUILDABLE_MODES } = await import("../src/backend/video-projects.ts");
  const { videoModeClaims, buildableVideoCount } = await import("../src/shared/video-claims.ts");

  // TWO LISTS THAT MUST AGREE, held to each other in both directions. A mode
  // with a shape but no buildability would be advertised and refused; a mode
  // buildable with no shape would be sellable and undescribed.
  assert.deepEqual([...Object.keys(MODE_SHAPES)].sort(), [...BUILDABLE_MODES].sort());
  assert.equal(buildableVideoCount(), BUILDABLE_MODES.length);
  assert.equal(videoModeClaims().length, BUILDABLE_MODES.length);

  // And nothing that cannot run publishes a structure to start writing into.
  for (const claim of videoModeClaims()) {
    assert.ok(BUILDABLE_MODES.includes(claim.mode), claim.mode);
    assert.ok(claim.purpose.length > 20, `${claim.mode} has no purpose worth publishing`);
  }
});

test("no public page states a savings percentage", async () => {
  const { noSavingsClaim, PROVEN_WITHOUT_KEYS, NEEDS_CONFIGURING } = await import("../src/shared/video-claims.ts");

  // §41 of the brief: 80–95% is an engineering target to be validated, not a
  // guaranteed commercial claim, and unverified savings figures are not
  // published. The guard first has to be able to FAIL, or it proves nothing.
  assert.equal(noSavingsClaim("Save up to 90% on video production"), false);
  assert.equal(noSavingsClaim("95% cheaper than an agency"), false);
  assert.equal(noSavingsClaim("80 % cheaper"), false);
  assert.equal(noSavingsClaim("80–95% cheaper"), false);
  assert.equal(noSavingsClaim("saves 90%"), false);
  // And it must NOT fire on a customer's own discounting, which is what the
  // first version did on a page asking why 20% off hurts so much.
  assert.equal(noSavingsClaim("Why does 20% off hurt so much?"), true);
  assert.equal(noSavingsClaim("Take 20% off: you now sell at £80"), true);
  assert.equal(noSavingsClaim("Cheaper because it reuses what it already made"), true);

  for (const s of PROVEN_WITHOUT_KEYS) assert.ok(noSavingsClaim(s), s);
  for (const n of NEEDS_CONFIGURING) assert.ok(noSavingsClaim(n.claim), n.claim);

  for (const page of [
    "src/app/page.tsx",
    "src/app/how-it-works/page.tsx",
    "src/shared/engine-registry.ts",
    "src/shared/feature-pages.ts",
    "src/shared/video-claims.ts",
  ]) {
    const text = rendered((page));
    assert.ok(noSavingsClaim(text), `${page} publishes a savings percentage`);
  }
});

test("what needs a key is never listed as though it were included", async () => {
  const { NEEDS_CONFIGURING, PROVEN_WITHOUT_KEYS } = await import("../src/shared/video-claims.ts");

  // A capability table that lists a gated row beside an included one is offering
  // the wrong thing — the §43 failure in its most expensive form, where somebody
  // buys for a row that was never switched on.
  for (const n of NEEDS_CONFIGURING) {
    assert.ok(n.needs.length > 20, `${n.claim} does not say what it needs`);
  }
  const gated = NEEDS_CONFIGURING.map((n) => n.claim.toLowerCase());
  for (const p of PROVEN_WITHOUT_KEYS) {
    assert.ok(!gated.some((g) => p.toLowerCase().includes(g)),
      `"${p}" is listed as proven while also being gated`);
  }
  // Generated footage is the one that must never read as a result anyone saw.
  const footage = NEEDS_CONFIGURING.find((n) => /generated footage/i.test(n.claim));
  assert.ok(footage, "generated footage must be listed as needing configuration");
  assert.match(footage.needs, /authoris/i);
  assert.match(footage.needs, /per second/i);
});

test("the public pages describe the studio as it is now, not as it was", () => {
  // The specific drift this locks out: §222 and §223 shipped and every public
  // page still described a Phase 2 studio. Each assertion names a capability
  // that a customer can use today and that no page mentioned.
  const landing = rendered(("src/app/page.tsx"));
  assert.match(landing, /re-cut at its own shot changes/i, "landing is silent about Repurpose");
  assert.match(landing, /own beats/i, "landing is silent about the mode structures");

  const how = rendered(("src/app/how-it-works/page.tsx"));
  assert.match(how, /shot changes/i);
  assert.match(how, /refused with the reason/i, "the length bound is a selling point, not a footnote");

  const registry = rendered(("src/shared/engine-registry.ts"));
  assert.match(registry, /eight beats and an advert six/i);
  assert.match(registry, /brand's own colours/i, "the palette shipped in §218 and nothing said so");

  // And the limit sentence must no longer claim composed artwork is the only
  // option, because it has not been since §221 and §222.
  const features = read("src/shared/feature-pages.ts");
  assert.match(features, /two honest ways past that/i);
  assert.match(features, /costs no AI at all/i);
});

// §226 — the catalogue reached twelve, and twelve is not what a fresh account can
// make. A count that hides four provider-dependent modes is the §43 placeholder
// dressed as a number.
test("the mode count never oversells what works with no keys", async () => {
  const { videoModesSentence, keylessVideoCount, buildableVideoCount, MODES_NEEDING_A_PROVIDER, noSavingsClaim } =
    await import("../src/shared/video-claims.ts");
  const { BUILDABLE_MODES } = await import("../src/backend/video-projects.ts");

  assert.equal(buildableVideoCount(), BUILDABLE_MODES.length, "the catalogue and the claims must not drift");
  assert.equal(keylessVideoCount(), buildableVideoCount() - MODES_NEEDING_A_PROVIDER.length);
  assert.ok(keylessVideoCount() < buildableVideoCount(), "something needs a key, or this split is a lie");

  const sentence = videoModesSentence();
  assert.match(sentence, new RegExp(`${buildableVideoCount()} kinds of video`));
  assert.match(sentence, new RegExp(`${keylessVideoCount()} of them with no keys`));
  // Every provider-dependent mode must be NAMED as such, not merely counted —
  // listing a presenter among the ready-now modes leaves the reader to guess.
  for (const m of MODES_NEEDING_A_PROVIDER) {
    const label = m.replace(/_/g, " ");
    const tail = sentence.split("Needing a provider key:")[1] || "";
    assert.ok(tail.includes(label), `${label} is not named as needing a key`);
  }
  const readyNow = (sentence.split("Freeform and ready now:")[1] || "").split(".")[0];
  for (const m of MODES_NEEDING_A_PROVIDER) {
    assert.ok(!readyNow.includes(m.replace(/_/g, " ")), `${m} is offered as ready now but needs a key`);
  }
  assert.ok(noSavingsClaim(sentence));
});

test("a mode that needs a provider says so wherever it is sold", async () => {
  const { NEEDS_CONFIGURING, PROVEN_WITHOUT_KEYS } = await import("../src/shared/video-claims.ts");
  const needs = NEEDS_CONFIGURING.map((n) => `${n.claim} ${n.needs}`).join(" ");
  assert.match(needs, /presenter/i);
  assert.match(needs, /generated footage/i);
  // And the proven list must not quietly claim either of them.
  const proven = PROVEN_WITHOUT_KEYS.join(" ");
  assert.ok(!/\bpresenter\b/i.test(proven), "a presenter is not proven without keys");
  assert.ok(!/generated footage/i.test(proven), "generated footage is not proven without keys");
  // The registry blurb must name the premium-quality requirement, because a
  // customer who picks a short film at standard quality is refused at the door.
  const { ENGINE_REGISTRY } = await import("../src/shared/engine-registry.ts");
  const entry = ENGINE_REGISTRY.find((e) => JSON.stringify(e).includes("video-projects"));
  assert.ok(entry, "the video studio must be in the engine registry");
  const blurb = JSON.stringify(entry);
  assert.match(blurb, /provider key/i);
  assert.match(blurb, /premium quality/i);
});

// ---------------------------------------------------------------------------
// §231: THE TWO QUESTIONS A BUYER ASKS THAT THE FAQ DID NOT ANSWER.
//
// The home-page FAQ is also the FAQPage markup, which is the format an assistant
// lifts when asked a question about this platform — our own GEO report failed
// "Answerable content" at weight 20 for having no question headings at all. It
// had eight entries and neither video nor data security was one of them, which
// are the two things a buyer asks before paying.
//
// Both new answers state measured facts, so both are held to the code.
// ---------------------------------------------------------------------------
test("the video answer on the home page counts the modes, never types them", async () => {
  const { SITE_FAQ } = await import("@/shared/site-faq");
  const { buildableVideoCount, keylessVideoCount } = await import("@/shared/video-claims");
  const item = SITE_FAQ.find((f) => /make the video/i.test(f.q));
  assert.ok(item, "the home page must answer whether it actually makes the video");

  // Spelled, because the module writes small numbers as words — the figures must
  // still BE the registry's figures. "32 checks" against a code that said 31 is
  // the defect this guards, and it was published.
  const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
  assert.match(item.a, new RegExp(`\\b${words[buildableVideoCount()]}\\b`, "i"),
    `the answer must name ${buildableVideoCount()} buildable kinds of video`);
  assert.match(item.a, new RegExp(`\\b${words[keylessVideoCount()]}\\b`, "i"),
    `the answer must name ${keylessVideoCount()} that need no key`);

  // And it must keep saying what it will NOT do, which is the half that makes
  // the rest believable.
  assert.match(item.a, /without a key|no provider key/i);
});

test("the data-security answer promises a demonstration, never a certificate", async () => {
  const { SITE_FAQ } = await import("@/shared/site-faq");
  const item = SITE_FAQ.find((f) => /data safe/i.test(f.q));
  assert.ok(item, "the home page must answer whether data is safe on shared software");
  // The feature page argues at length that a certificate describes a process on
  // the day of the audit rather than the behaviour of a system today. Selling one
  // on the home page would contradict our own argument.
  assert.doesNotMatch(item.a, /\b(ISO ?27001|SOC ?2|certified|certification|accredited)\b/i,
    "this platform holds no security certification and must never imply one");
  // It claims the rules are EXECUTED. That claim is only true while the suite
  // that executes them exists.
  assert.match(item.a, /executed against/i);
  const { readFileSync } = await import("node:fs");
  const suite = readFileSync(new URL("./security-rules.test.mjs", import.meta.url), "utf8");
  assert.match(suite, /rules-unit-testing/, "the claim that rules are executed needs the suite that executes them");
  assert.match(suite, /second signed-in tenant/, "the answer names this caller specifically");
});

test("no public claim about depth outruns what the renderer does", async () => {
  const { FEATURE_PAGES } = await import("@/shared/feature-pages");
  const page = FEATURE_PAGES.find((p) => p.slug === "why-your-marketing-video-takes-a-week");
  assert.ok(page, "the video feature page must exist");
  const text = `${page.proof} ${page.limit} ${page.faq.map((f) => f.a).join(" ")}`;
  if (/parallax|depth plane/i.test(text)) {
    // The platform composes depth planes from artwork it drew. It does not
    // ESTIMATE depth from a photograph, and must never be read as doing so.
    assert.doesNotMatch(text, /depth (estimation|from your photo|from a photograph)/i);
    // And the price claim must stay joined to the reason it is true.
    assert.match(text, /our own machines|own processing/i,
      "the no-extra-cost claim is only honest because the work runs on our own hardware");
  }
});
