import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// THIS PLATFORM'S OWN DATA-PROTECTION REGISTRATION.
//
// The privacy policy names MarketWar OS as the data controller in its first
// paragraph and, until now, said nothing about where that controller is
// registered — the one fact a reader checking up on us would actually look for,
// and the one a regulator expects to find.
//
// WHAT THESE TESTS CAN AND CANNOT PROVE. They prove the number is well-formed,
// that it reaches both legal surfaces, and that a wrong override publishes
// nothing rather than ours. They CANNOT prove the registration is real: that
// lives on the ICO's public register, which this container cannot reach, so
// nothing here should be read as verification of it.

const site = await import("../src/shared/site.ts");

test("the operator's registration is well-formed and reaches the surfaces", () => {
  const ico = site.icoRegistration();
  assert.equal(ico, "C2089949");
  assert.equal(site.isIcoRegistrationFormat(ico), true);

  // Both legal surfaces must state it, and both must read it from the one
  // place — a second copy is a second thing to forget to correct.
  const privacy = readFileSync(new URL("../src/app/privacy/page.tsx", import.meta.url), "utf8");
  assert.match(privacy, /icoRegistration/, "the privacy policy must state where the controller is registered");
  assert.match(privacy, /Information Commissioner/);
  const entity = readFileSync(new URL("../src/components/LegalEntity.tsx", import.meta.url), "utf8");
  assert.match(entity, /icoRegistration/);
  // NOT HARD-CODED AT THE SURFACES. A literal on a page is how one gets
  // corrected and the other does not.
  assert.doesNotMatch(privacy, /C2089949/);
  assert.doesNotMatch(entity, /C2089949/);
});

test("the registration survives an unconfigured trading identity", () => {
  // The identity block used to be all-or-nothing: with the company name still
  // unset it printed "these details are not yet published" and withheld the one
  // identifier the operator HAS supplied. A fact we hold and do not state is
  // not caution — it is a smaller version of the same gap.
  const entity = readFileSync(new URL("../src/components/LegalEntity.tsx", import.meta.url), "utf8");
  const unconfigured = entity.slice(entity.indexOf("if (!legalEntityConfigured)"), entity.indexOf("return (", entity.indexOf("legalEntityConfigured)")) + 600);
  assert.match(unconfigured, /<IcoLine \/>/, "the unconfigured branch must still state the registration");
  // And the configured branch too, or it would appear and then vanish the day
  // the company name is finally set.
  assert.equal((entity.match(/<IcoLine \/>/g) || []).length, 2, "both branches render it");
});

test("A WRONG OVERRIDE PUBLISHES NOTHING, never ours", () => {
  const before = process.env.NEXT_PUBLIC_ICO_REGISTRATION;
  try {
    // Another operator setting this is plainly trying to state THEIR
    // registration. Quietly showing them ours would be a lie told about a
    // regulator on their own legal page.
    for (const bad of ["banana", "C208994", "C20899499", "Z", "  ", "C2089949X", "12089949"]) {
      process.env.NEXT_PUBLIC_ICO_REGISTRATION = bad;
      assert.equal(site.icoRegistration(), "", `"${bad}" must publish nothing`);
    }
    // A well-formed override wins outright.
    for (const good of ["Z1234567", "ZA123456", "c7654321"]) {
      process.env.NEXT_PUBLIC_ICO_REGISTRATION = good;
      assert.equal(site.icoRegistration(), good.toUpperCase(), "a valid override must win, and normalise case");
    }
    process.env.NEXT_PUBLIC_ICO_REGISTRATION = "  Z1234567  ";
    assert.equal(site.icoRegistration(), "Z1234567", "surrounding whitespace is trimmed, not treated as malformed");
    // SET-BUT-EMPTY AND UNSET ARE DIFFERENT ANSWERS. An unset variable means
    // nobody expressed a view, so our own number applies; an empty one is an
    // operator saying "I have no registration to state", and publishing ours
    // over that would be the lie this whole rule exists to prevent.
    process.env.NEXT_PUBLIC_ICO_REGISTRATION = "";
    assert.equal(site.icoRegistration(), "", "set-but-empty means publish nothing");
    delete process.env.NEXT_PUBLIC_ICO_REGISTRATION;
    assert.equal(site.icoRegistration(), "C2089949", "unset means this deployment's own number");
  } finally {
    if (before === undefined) delete process.env.NEXT_PUBLIC_ICO_REGISTRATION;
    else process.env.NEXT_PUBLIC_ICO_REGISTRATION = before;
  }
});

test("the format check is a SHAPE check and does not claim more", () => {
  // It cannot tell a real registration from a well-formed invention, and
  // pretending otherwise would be the more dangerous claim. What it stops is a
  // half-typed or empty value being published as a regulatory identifier.
  assert.equal(site.isIcoRegistrationFormat("C2089949"), true);
  assert.equal(site.isIcoRegistrationFormat("Z1234567"), true, "the older seven-digit Z format");
  assert.equal(site.isIcoRegistrationFormat("ZA123456"), true, "the ZA six-digit format");
  assert.equal(site.isIcoRegistrationFormat("C0000000"), true, "well-formed and certainly not real — the check cannot tell");
  for (const bad of ["", null, undefined, "C208994", "CC2089949", "2089949", "C 2089949", "C2089949 extra"]) {
    assert.equal(site.isIcoRegistrationFormat(bad), false, `${JSON.stringify(bad)} is not the shape`);
  }
});

test("it is catalogued, so the one diagnostic that answers 'what does this deployment hold' can see it", async () => {
  const { ENV_CATALOGUE } = await import("../src/shared/env-catalogue.ts");
  const entry = ENV_CATALOGUE.find((e) => e.name === "NEXT_PUBLIC_ICO_REGISTRATION");
  assert.ok(entry, "an override nothing catalogues is an override nobody can tell is set");
  assert.equal(entry.secret, false, "a public register entry is not a credential");
  assert.equal(entry.group, "Legal");
});

// ---------------------------------------------------------------------------
// THE GO-LIVE GATE READS THE BUILD, NOT THE REQUEST.
//
// Measured on a production server, not reasoned about: with
// NEXT_PUBLIC_LEGAL_ENTITY_NAME and NEXT_PUBLIC_REGISTERED_ADDRESS present in
// the server's environment but absent from the build,
//
//   GET /api/health/live  →  the trading-identity blocker GONE, goPublic clear
//   GET /terms            →  "registered details are not yet published here"
//
// because the page renders a module-scope constant Next bakes in, while the
// check used `s("NEXT_PUBLIC_…")` — a computed-key lookup Next cannot inline,
// so it read the live process. An owner who pastes the values into the hosting
// dashboard and does not redeploy was therefore told the legal blocker was
// cleared while the site still named nobody. That is the same defect class as
// the comment already beside this finding (which checked a variable name the
// page did not read), one level deeper: right name, wrong moment.
// ---------------------------------------------------------------------------
test("A DASHBOARD CHANGE WITH NO REDEPLOY DOES NOT CLEAR THE TRADING-IDENTITY BLOCKER", async () => {
  const { readLaunchEnv, launchReport } = await import("../src/backend/launch-check.ts");

  // The environment an owner would have after pasting the values in and NOT
  // redeploying: the variables are set in the process, and the build has
  // nothing. Only `VERCEL_ENV=production` makes this a public-launch check.
  const envWithValues = {
    VERCEL_ENV: "production",
    NEXT_PUBLIC_LEGAL_ENTITY_NAME: "Set In The Dashboard Ltd",
    NEXT_PUBLIC_REGISTERED_ADDRESS: "1 Dashboard Street, London",
  };
  const notInTheBuild = { legalEntityName: "", legalEntityAddress: "" };

  const stale = launchReport(readLaunchEnv(envWithValues, undefined, notInTheBuild));
  const staleFinding = stale.findings.find((f) => f.id === "no-legal-entity");
  assert.ok(staleFinding, "the gate cleared the legal blocker from variables the page cannot see");
  assert.equal(staleFinding.severity, "blocker");
  assert.match(staleFinding.fix, /REDEPLOY/,
    "the fix must say a redeploy is required, or the owner repeats the same mistake");

  // And once it IS in the build, the blocker goes — including when the live
  // environment has nothing, which is what a Vercel build-time variable looks
  // like from inside a running server.
  const inTheBuild = { legalEntityName: "Really In The Build Ltd", legalEntityAddress: "2 Build Road, London" };
  const fresh = launchReport(readLaunchEnv({ VERCEL_ENV: "production" }, undefined, inTheBuild));
  assert.equal(fresh.findings.some((f) => f.id === "no-legal-entity"), false,
    "the blocker survived a build that does name the trader");
});

test("the page and the gate read ONE source for the trader's details", async () => {
  // Not a grep for a variable name: both modules are imported and asked.
  // `shared/legal-entity.ts` captures the literal reads at module load, so this
  // also pins the semantics — a later edit that makes either side re-read
  // `process.env` per request puts the two back out of step.
  const shared = await import("../src/shared/legal-entity.ts");
  const component = await import("../src/components/LegalEntity.tsx");
  assert.equal(component.legalEntityConfigured, shared.legalEntityConfigured,
    "the Terms page and the shared source disagree about whether the trader is named");

  const before = shared.legalEntityConfigured;
  process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME = "Changed After Load Ltd";
  process.env.NEXT_PUBLIC_REGISTERED_ADDRESS = "3 Late Lane";
  try {
    assert.equal(shared.legalEntityConfigured, before,
      "the trading identity was re-read after module load — in a real build that value is baked in, so a module that re-reads it reports something the page will never show");
  } finally {
    delete process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME;
    delete process.env.NEXT_PUBLIC_REGISTERED_ADDRESS;
  }
});

// ---------------------------------------------------------------------------
// THE TRADING NAME IS STATED; THE ADDRESS IS NOT INVENTED.
//
// The owner supplied "JNN Global Ltd", so it is written down the way the ICO
// registration is written down — a public fact about this deployment's
// operator, with an override for anybody else running this code. The
// registered office is NOT, and this file is where that asymmetry is held:
// an address is not a fact anybody can infer, and an invented one in a contract
// is a fabrication in the document where fabrication matters least excusably.
// ---------------------------------------------------------------------------
test("the operator's trading name is published, and a different operator overrides it", async () => {
  const saved = process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME;
  const load = async (tag) => (await import(`../src/shared/legal-entity.ts?name=${tag}`)).LEGAL_ENTITY;
  try {
    delete process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME;
    const ours = await load("unset");
    assert.equal(ours.name, "JNN Global Ltd", "the operator's own trading name is not stated");

    process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME = "Someone Else Ltd";
    assert.equal((await load("override")).name, "Someone Else Ltd", "an override did not win");

    // SET-BUT-EMPTY IS SOMEBODY SAYING "state no trading name for me", and
    // printing ours on their legal page would be a lie about who they are.
    process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME = "";
    assert.equal((await load("empty")).name, "", "an empty override fell back to the operator's own name");
  } finally {
    if (saved === undefined) delete process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME; else process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME = saved;
  }
});

test("THE TRADER IS NAMED IN FULL, AND A DIFFERENT OPERATOR IS NEVER SHOWN OURS", async () => {
  // THIS TEST CHANGED SHAPE RATHER THAN RELAXING. It was written an hour before
  // the owner supplied the registered office, and it forbade any address-shaped
  // literal in this file — the right guard while the only way an address could
  // appear was invention. Now there is a real one, supplied by the owner, the
  // property worth holding is different: that what is published is EXACTLY what
  // was supplied, that another operator's deployment never shows it, and that
  // the VAT number still has no fallback because we have not been given one.
  const load = async (tag) => import(`../src/shared/legal-entity.ts?full=${tag}`);
  const saved = {
    name: process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME,
    addr: process.env.NEXT_PUBLIC_REGISTERED_ADDRESS,
    legacy: process.env.NEXT_PUBLIC_LEGAL_ENTITY_REGISTERED_ADDRESS,
    num: process.env.NEXT_PUBLIC_COMPANY_NUMBER,
    vat: process.env.NEXT_PUBLIC_VAT_NUMBER,
    ch: process.env.NEXT_PUBLIC_COMPANIES_HOUSE_URL,
  };
  try {
    for (const k of ["NEXT_PUBLIC_LEGAL_ENTITY_NAME", "NEXT_PUBLIC_REGISTERED_ADDRESS", "NEXT_PUBLIC_LEGAL_ENTITY_REGISTERED_ADDRESS", "NEXT_PUBLIC_COMPANY_NUMBER", "NEXT_PUBLIC_VAT_NUMBER", "NEXT_PUBLIC_COMPANIES_HOUSE_URL"]) delete process.env[k];

    const mod = await load("ours");
    assert.equal(mod.LEGAL_ENTITY.name, "JNN Global Ltd");
    assert.equal(mod.LEGAL_ENTITY.number, "15405437");
    assert.equal(mod.LEGAL_ENTITY.address, "Fairford Road, Kingstanding, Birmingham, United Kingdom, B44 8DJ");
    assert.equal(mod.legalEntityConfigured, true, "the trader is still not named");

    // A VAT NUMBER WE WERE NEVER GIVEN STAYS ABSENT. Inventing one is a
    // criminal matter rather than an embarrassment.
    assert.equal(mod.LEGAL_ENTITY.vat, "", "a VAT number appeared from nowhere");

    // The register link is DERIVED from the number, so the two cannot drift.
    assert.equal(mod.companiesHouseUrl(), "https://find-and-update.company-information.service.gov.uk/company/15405437");

    // AND THE GO-LIVE GATE GOES GREEN ON THIS BLOCKER. The whole point.
    const lc = await import("../src/backend/launch-check.ts");
    const report = lc.launchReport(lc.readLaunchEnv({ VERCEL_ENV: "production" }, undefined,
      { legalEntityName: mod.LEGAL_ENTITY.name, legalEntityAddress: mod.LEGAL_ENTITY.address }));
    assert.equal(report.findings.some((f) => f.id === "no-legal-entity"), false,
      "the trading-identity blocker survived a build that names the trader in full");
  } finally {
    for (const [k, v] of [["NEXT_PUBLIC_LEGAL_ENTITY_NAME", saved.name], ["NEXT_PUBLIC_REGISTERED_ADDRESS", saved.addr], ["NEXT_PUBLIC_LEGAL_ENTITY_REGISTERED_ADDRESS", saved.legacy], ["NEXT_PUBLIC_COMPANY_NUMBER", saved.num], ["NEXT_PUBLIC_VAT_NUMBER", saved.vat], ["NEXT_PUBLIC_COMPANIES_HOUSE_URL", saved.ch]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("another operator's deployment publishes THEIR details, or none", async () => {
  const load = async (tag) => import(`../src/shared/legal-entity.ts?other=${tag}`);
  const saved = { name: process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME, addr: process.env.NEXT_PUBLIC_REGISTERED_ADDRESS, num: process.env.NEXT_PUBLIC_COMPANY_NUMBER, ch: process.env.NEXT_PUBLIC_COMPANIES_HOUSE_URL };
  try {
    process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME = "Someone Else Ltd";
    process.env.NEXT_PUBLIC_REGISTERED_ADDRESS = "1 Other Street, Leeds, LS1 1AA";
    process.env.NEXT_PUBLIC_COMPANY_NUMBER = "87654321";
    delete process.env.NEXT_PUBLIC_COMPANIES_HOUSE_URL;
    const theirs = await load("set");
    assert.equal(theirs.LEGAL_ENTITY.name, "Someone Else Ltd");
    assert.equal(theirs.LEGAL_ENTITY.address, "1 Other Street, Leeds, LS1 1AA");
    assert.equal(theirs.companiesHouseUrl(), "https://find-and-update.company-information.service.gov.uk/company/87654321",
      "the register link still pointed at the operator's own company");

    // SET-BUT-EMPTY: they have said "state nothing for me". Showing JNN Global
    // Ltd on somebody else's legal page would be a lie about who they are.
    process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME = "";
    process.env.NEXT_PUBLIC_REGISTERED_ADDRESS = "";
    process.env.NEXT_PUBLIC_COMPANY_NUMBER = "";
    const silent = await load("empty");
    assert.equal(silent.LEGAL_ENTITY.name, "");
    assert.equal(silent.LEGAL_ENTITY.address, "");
    assert.equal(silent.legalEntityConfigured, false);
    assert.equal(silent.companiesHouseUrl(), "", "a register link was published for a company that was never named");
  } finally {
    for (const [k, v] of [["NEXT_PUBLIC_LEGAL_ENTITY_NAME", saved.name], ["NEXT_PUBLIC_REGISTERED_ADDRESS", saved.addr], ["NEXT_PUBLIC_COMPANY_NUMBER", saved.num], ["NEXT_PUBLIC_COMPANIES_HOUSE_URL", saved.ch]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
