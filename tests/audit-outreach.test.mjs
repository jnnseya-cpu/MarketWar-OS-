import { test } from "node:test";
import assert from "node:assert/strict";

// ---------------------------------------------------------------------------
// THE JOIN BETWEEN THE ASSET AND THE ASK.
//
// The free audit works, is confirmed live, and needs no account or card. The
// acquisition ledger counts how many people were actually asked. For eight
// months nothing connected them: `grep -rln crawlSite src/backend/` returned
// the audit route, the deep crawler and the blog SEO gate, and nothing on the
// acquisition path — so the first message was hand-typed, which is why exactly
// one has ever been sent.
//
// What these tests hold is the part that makes such a message defensible: it
// quotes only what was MEASURED, in the audit's own words, and it refuses to
// write anything at all about a site our own instrument says is fine.
// ---------------------------------------------------------------------------

const { outreachFromAudit, pointsWorthMaking, QUIET_ABOVE } = await import("../src/backend/audit-outreach.ts");
const { AUDIT_COPY } = await import("../src/shared/audit-copy.ts");

/** A crawl report with the findings asked for. */
const report = (over = {}) => ({
  ok: true, url: "https://plumber.example/", finalUrl: "https://plumber.example/",
  https: true, score: 54, grade: "D", findings: [], ...over,
});
const finding = (label, over = {}) => ({
  area: AUDIT_COPY[label]?.area || "SEO", label, severity: "fail", detail: "measured detail", weight: 5, ...over,
});

test("a message quotes only findings that were measured, and the audit's own cost sentence", () => {
  const r = report({ findings: [
    finding("Title tag", { weight: 9 }),
    finding("Meta description", { weight: 7, severity: "warn" }),
    // UNMEASURED: a JavaScript-rendered page, not a failed check. Telling a
    // stranger their title is missing when we could not read it is the one
    // thing that makes the whole message deniable.
    finding("Load time", { weight: 8, measured: false }),
  ] });
  const draft = outreachFromAudit(r, { fromName: "JNN" });
  assert.equal(draft.ok, true, draft.ok === false ? draft.reason : "");
  assert.equal(draft.points.length, 2, "an unmeasured finding reached the message");
  assert.ok(!draft.body.includes("Load time"), "an unmeasured check was quoted to the recipient");

  // Failures before warnings, heaviest first — the subject names the worst.
  assert.equal(draft.points[0].label, "Title tag");
  assert.match(draft.subject, /plumber\.example/);
  assert.match(draft.subject, /title tag/i);

  // Every cost sentence is the one a paying customer reads in their report.
  for (const p of draft.points) {
    assert.equal(p.costs, AUDIT_COPY[p.label].costs, `${p.label}'s cost sentence was rewritten`);
    assert.ok(draft.body.includes(AUDIT_COPY[p.label].costs), `${p.label}'s cost sentence is not in the message`);
  }
  // The score and the number of checks are stated, so nothing is implied.
  assert.match(draft.body, /54 out of 100/);
  assert.match(draft.body, /grade D/);
  assert.ok(draft.body.includes(draft.proofUrl), "the message does not carry the page that proves it");
  assert.match(draft.proofUrl, /\/audit\?url=https%3A%2F%2Fplumber\.example/);
  assert.ok(draft.body.trimEnd().endsWith("JNN"), "the sender is not named");
});

test("A SITE THAT IS FINE GETS NO MESSAGE, and the refusal says why", () => {
  const r = report({ score: QUIET_ABOVE + 1, grade: "A", findings: [finding("Title tag")] });
  const out = outreachFromAudit(r, { fromName: "JNN" });
  assert.equal(out.ok, false, "a well-scoring site was cold-emailed by our own tool");
  assert.match(out.reason, /nothing to say|above/i);
  assert.match(out.reason, /spam/i, "the refusal must say what emailing them anyway costs");
  assert.equal(out.score, QUIET_ABOVE + 1);
  // And the boundary is a boundary: one point below, there is a message.
  const just = outreachFromAudit(report({ score: QUIET_ABOVE, findings: [finding("Title tag")] }), { fromName: "JNN" });
  assert.equal(just.ok, true, `the threshold is off by one: ${just.ok === false ? just.reason : ""}`);
});

test("a site we could not read is not a prospect, and we do not guess why", () => {
  const out = outreachFromAudit(
    { ok: false, url: "https://gone.example/", https: true, score: 0, grade: "F", findings: [], error: "That website's address could not be looked up." },
    { fromName: "JNN" },
  );
  assert.equal(out.ok, false);
  assert.match(out.reason, /could not be read/i);
  assert.match(out.reason, /could not be looked up/, "the crawler's own reason is dropped");
});

test("a low score with nothing measurable behind it drafts nothing", () => {
  // The shape a JavaScript-rendered site produces: a bad score made entirely of
  // checks we could not read. A first message has to quote a number the
  // recipient can verify, and there is none.
  const r = report({ score: 31, findings: [
    finding("Title tag", { measured: false }),
    finding("Meta description", { measured: false }),
  ] });
  const out = outreachFromAudit(r, { fromName: "JNN" });
  assert.equal(out.ok, false, "a message was drafted out of checks we could not read");
  assert.match(out.reason, /measure/i);
});

test("a check that does not apply to this business is never quoted at it", () => {
  // The audit already decides applicability — an API company is not told it is
  // losing customers like a plumber. A cold email is where that mistake is
  // least recoverable, so the builder honours the same flag.
  const r = report({ findings: [
    finding("Title tag", { weight: 9, applicable: false }),
    finding("Meta description", { weight: 4 }),
  ] });
  const draft = outreachFromAudit(r, { fromName: "JNN" });
  assert.equal(draft.ok, true);
  assert.deepEqual(draft.points.map((p) => p.label), ["Meta description"]);
});

test("at most three problems, however many there are", () => {
  const labels = Object.keys(AUDIT_COPY).slice(0, 12);
  const r = report({ findings: labels.map((l, i) => finding(l, { weight: 12 - i })) });
  const draft = outreachFromAudit(r, { fromName: "JNN" });
  assert.equal(draft.ok, true);
  assert.equal(draft.points.length, 3, "a first message carried more than three problems");
  // And the cap is a cap, not a coincidence of the fixture.
  assert.equal(pointsWorthMaking(r.findings, 2).length, 2);
  assert.equal(pointsWorthMaking(r.findings, 99).length <= r.findings.length, true);
});

test("a finding with no cost sentence is left out rather than named bare", () => {
  const r = report({ findings: [
    finding("A check nobody wrote copy for", { weight: 10 }),
    finding("Title tag", { weight: 2 }),
  ] });
  const draft = outreachFromAudit(r, { fromName: "JNN" });
  assert.equal(draft.ok, true);
  assert.deepEqual(draft.points.map((p) => p.label), ["Title tag"],
    "a finding we cannot explain the cost of was quoted at a stranger");
});

test("drafting is never sending, and the law says so", async () => {
  const { OUTREACH_LAW } = await import("../src/backend/audit-outreach.ts");
  assert.match(OUTREACH_LAW, /never sending one|drafting one is never sending/i);
  // The builder has no sending seam at all: nothing it returns is a send, and
  // the module imports nothing that could send. This is asserted because the
  // acquisition ledger's "contacted" must mean a message that actually left.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/backend/audit-outreach.ts", import.meta.url), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(!/sendEmail|sendMail|smtp|recordAttempt/i.test(code),
    "the drafting module can send or can record an attempt — it must do neither");
});

// ---------------------------------------------------------------------------
// WHEN A SECURITY SCAN CAME WITH IT.
//
// "Anybody can send email that looks like it came from you" is sharper and more
// urgent than a meta description, and it is a PUBLIC FACT — a DNS record the
// recipient can check in a minute without talking to us. What these hold is the
// line that keeps it defensible: passive findings only, serious only, and the
// opening sentence says exactly what was read.
// ---------------------------------------------------------------------------
const { securityPointsWorthMaking } = await import("../src/backend/audit-outreach.ts");
const { SECURITY_COPY } = await import("../src/shared/security-copy.ts");

const scan = (findings, over = {}) => ({
  ok: true, url: "https://plumber.example/", finalUrl: "https://plumber.example/",
  platform: { platform: "wordpress", label: "WordPress", evidence: "", certain: true, edge: "none", server: "unknown", version: "", versionFrom: "", candidates: [], canSetHeaders: true },
  score: 20, grade: "F", findings, counts: { checked: 1, measured: 1, failed: 1, warned: 0, passed: 0, unknown: 0 },
  agentPrompt: "", doctrine: "", ...over,
});
const sf = (label, over = {}) => ({
  label, area: SECURITY_COPY[label]?.area || "Headers", severity: "critical",
  detail: "measured detail", weight: SECURITY_COPY[label]?.weight ?? 8, measured: true, ...over,
});

test("a serious security finding leads the message, in the scanner's own words", () => {
  const draft = outreachFromAudit(
    report({ findings: [finding("Title tag", { weight: 9 })] }),
    { fromName: "JNN", security: scan([sf("DMARC")]) },
  );
  assert.equal(draft.ok, true, draft.ok === false ? draft.reason : "");
  assert.equal(draft.points[0].label, "DMARC", "the security finding did not lead");
  assert.equal(draft.points[0].costs, SECURITY_COPY.DMARC.costs, "the cost sentence was rewritten");
  assert.ok(draft.body.includes(SECURITY_COPY.DMARC.costs));
  assert.match(draft.subject, /dmarc/i);
  // THE OPENING SENTENCE SAYS WHAT WAS READ. A security scan of somebody
  // else's site has to describe itself accurately in the first line, or the
  // message reads as a threat rather than as a finding.
  assert.match(draft.body, /what your site serves any visitor, plus your public DNS records/);
  // And the audit still contributes the rest.
  assert.ok(draft.points.some((p) => p.label === "Title tag"));
});

test("A GOOD WEBSITE WITH A FORGEABLE DOMAIN IS STILL WORTH TELLING", () => {
  // Scores 92 — above the quiet threshold, so the audit alone would say
  // nothing. Anybody can send invoices as them, which is the one thing that
  // actually costs them money.
  const good = report({ score: 92, grade: "A", findings: [finding("Title tag")] });
  assert.equal(outreachFromAudit(good, { fromName: "JNN" }).ok, false, "the quiet rule stopped working");

  const withSecurity = outreachFromAudit(good, { fromName: "JNN", security: scan([sf("DMARC")]) });
  assert.equal(withSecurity.ok, true, "a forgeable domain was withheld because the website scored well");
  assert.equal(withSecurity.points[0].label, "DMARC");
});

test("NOTHING THE AUTHORISED TIER FOUND CAN EVER REACH A STRANGER", () => {
  // The deep tier only runs on a site somebody confirmed is theirs, so a
  // `securityScan()` result contains none of these by construction. Excluded
  // by label as well, because being wrong here means telling a stranger we
  // went looking inside their site — which we did not.
  const probeFindings = ["Exposed .git directory", "Exposed environment file", "Exposed database backup", "Directory listing"].map((l) => sf(l));
  const points = securityPointsWorthMaking(scan(probeFindings));
  assert.deepEqual(points, [], `a probe finding was selected for a cold message: ${points.map((p) => p.label).join(", ")}`);

  const draft = outreachFromAudit(report({ findings: [finding("Title tag")] }), { fromName: "JNN", security: scan(probeFindings) });
  assert.equal(draft.ok, true);
  for (const p of draft.points) {
    assert.ok(!/Exposed|Directory listing/.test(p.label), `${p.label} reached a cold message`);
  }
  assert.ok(!/\.git|\.env|backup/i.test(draft.body), "the message mentions something only the deep tier could know");
});

test("only serious security findings are a reason to email somebody", () => {
  // A missing Permissions-Policy is real and is not a reason to interrupt a
  // stranger who has never heard of us.
  const minor = securityPointsWorthMaking(scan([sf("Permissions-Policy", { severity: "low", weight: 3 })]));
  assert.deepEqual(minor, []);
  const unmeasured = securityPointsWorthMaking(scan([sf("DMARC", { measured: false })]));
  assert.deepEqual(unmeasured, [], "an unmeasured check was quoted at a stranger");
  const serious = securityPointsWorthMaking(scan([sf("DMARC"), sf("HTTPS"), sf("Cookie flags", { severity: "high" })]));
  assert.equal(serious.length, 3);
  // Heaviest first: DMARC (10) and HTTPS (10) above cookie flags (8).
  assert.equal(serious[serious.length - 1].label, "Cookie flags");
  // A scan that failed contributes nothing rather than throwing.
  assert.deepEqual(securityPointsWorthMaking(scan([], { ok: false })), []);
  assert.deepEqual(securityPointsWorthMaking(null), []);
});

test("three points total, however many each source offers", () => {
  const draft = outreachFromAudit(
    report({ findings: [finding("Title tag", { weight: 9 }), finding("Meta description", { weight: 8 }), finding("Load time", { weight: 7 })] }),
    { fromName: "JNN", security: scan([sf("DMARC"), sf("HTTPS")]) },
  );
  assert.equal(draft.ok, true);
  assert.equal(draft.points.length, 3, "a first message carried more than three problems");
  assert.deepEqual(draft.points.slice(0, 2).map((p) => p.label), ["DMARC", "HTTPS"]);
});
