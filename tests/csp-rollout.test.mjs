import { test } from "node:test";
import assert from "node:assert/strict";

// ---------------------------------------------------------------------------
// ENFORCING A STRICT POLICY IS A DECISION, AND THIS IS WHERE IT GETS ITS DATA.
//
// Our own scanner reports `Content-Security-Policy` as CRITICAL on
// marketwaros.com, correctly: the enforced policy allows `'unsafe-inline'` in
// `script-src`. The remedy it prints — a per-request nonce — costs 95 static
// pages, because a nonce needs `headers()` and a root layout that calls it is
// dynamically rendered. So the strict policy ships report-only first and the
// browsers say what it would break.
//
// THE ASSERTION THIS FILE EXISTS FOR is the one in capitals below: no reports
// is NOT safe to enforce. An empty counter is equally consistent with nobody
// having visited since the instance started, and a tool that answers "green"
// to that question is the same class of defect as a check that passes because
// it never ran.
// ---------------------------------------------------------------------------

const csp = await import("../src/backend/csp-reports.ts");

/** The old `report-uri` shape, which is what most browsers still post. */
const classic = (over = {}) => ({
  "csp-report": {
    "document-uri": "https://www.marketwaros.com/audit?ref=x",
    "violated-directive": "script-src 'self' https://www.googletagmanager.com",
    "effective-directive": "script-src",
    "blocked-uri": "inline",
    ...over,
  },
});

/** The Reporting API shape, which is what newer ones post. */
const modern = (over = {}) => ({
  type: "csp-violation",
  body: { documentURL: "https://www.marketwaros.com/", effectiveDirective: "script-src", blockedURL: "inline", ...over },
});

test("both report shapes are understood, and the directive is reduced to its name", () => {
  csp.__resetCspReports();
  assert.deepEqual(csp.normalise(classic()), {
    directive: "script-src", blocked: "inline", page: "https://www.marketwaros.com/audit",
  });
  assert.deepEqual(csp.normalise(modern()), {
    directive: "script-src", blocked: "inline", page: "https://www.marketwaros.com/",
  });
  // A violated-directive arrives carrying the whole policy that was in force.
  // That is a fact about the policy, not about this violation.
  const wordy = csp.normalise({ "csp-report": { "violated-directive": "style-src 'self' 'unsafe-inline'", "blocked-uri": "inline", "document-uri": "https://x.test/" } });
  assert.equal(wordy.directive, "style-src");
  // Nothing usable in, nothing out.
  assert.equal(csp.normalise({}), null);
  assert.equal(csp.normalise({ "csp-report": { "blocked-uri": "inline" } }), null);
});

test("a host is reduced to its origin, and the page keeps no query string", () => {
  csp.__resetCspReports();
  // A HUNDRED PATHS ON ONE CDN IS ONE DECISION. Keeping them would also turn a
  // diagnostic into a log of which pages visitors read.
  const n = csp.normalise(classic({ "blocked-uri": "https://cdn.example.com/a/b/c.js?v=9" }));
  assert.equal(n.blocked, "https://cdn.example.com");
  assert.equal(n.page, "https://www.marketwaros.com/audit", "a query string survived into the counter");
});

test("repeats are counted, not accumulated", () => {
  csp.__resetCspReports();
  for (let i = 0; i < 5; i++) csp.recordViolation(classic());
  csp.recordViolation(classic({ "blocked-uri": "https://evil.example/x.js" }));
  const rows = csp.violations();
  assert.equal(rows.length, 2, "the same violation was stored five times");
  assert.equal(rows[0].count, 5, "commonest first, with its count");
  assert.equal(rows[1].count, 1);
  assert.ok(rows[0].firstAt && rows[0].lastAt);
});

test("THE RAREST IS DROPPED AT THE CAP, NEVER THE NEWEST", () => {
  csp.__resetCspReports();
  // One violation reported many times, then enough distinct ones to overflow.
  for (let i = 0; i < 50; i++) csp.recordViolation(classic({ "blocked-uri": "https://busy.example/x.js" }));
  for (let i = 0; i < csp.MAX_KINDS + 10; i++) csp.recordViolation(classic({ "blocked-uri": `https://one-off-${i}.example/x.js` }));
  const rows = csp.violations();
  assert.ok(rows.length <= csp.MAX_KINDS, `the cap did not hold: ${rows.length}`);
  assert.equal(rows[0].blocked, "https://busy.example", "the commonest violation was evicted");
  // And the newest singleton survived, because a NEW distinct violation is the
  // one thing this exists to notice.
  assert.ok(rows.some((r) => r.blocked === `https://one-off-${csp.MAX_KINDS + 9}.example`),
    "the newest violation was dropped in favour of older singletons");
});

test("NO REPORTS IS NOT A GREEN LIGHT — it is an unanswered question", () => {
  csp.__resetCspReports();
  const empty = csp.verdict();
  assert.equal(empty.safeToEnforce, null,
    "an empty counter was read as safe to enforce — which is equally consistent with no traffic at all");
  assert.match(empty.why, /not the same as none happening|recycled/i);
  assert.equal(empty.scriptBlocking, 0);
  assert.match(csp.CSP_ROLLOUT_LAW, /empty report list is not evidence of safety/i);
});

test("a script violation refuses enforcement; a style-only one does not", () => {
  csp.__resetCspReports();
  csp.recordViolation(classic({ "effective-directive": "style-src", "blocked-uri": "inline" }));
  const styleOnly = csp.verdict();
  assert.equal(styleOnly.safeToEnforce, true, "a style violation blocked the script decision");
  assert.equal(styleOnly.scriptBlocking, 0);

  csp.recordViolation(classic({ "effective-directive": "script-src-elem", "blocked-uri": "inline" }));
  const withScript = csp.verdict();
  assert.equal(withScript.safeToEnforce, false, "a script-src-elem violation was not counted as a script violation");
  assert.equal(withScript.scriptBlocking, 1);
  assert.match(withScript.why, /block/i);
});

test("the report-only policy differs from the enforced one in exactly one directive", async () => {
  // A report-only policy that differs in several ways cannot tell you WHICH
  // difference caused a report, which makes the whole exercise unreadable.
  const { readFileSync } = await import("node:fs");
  const cfg = readFileSync(new URL("../next.config.mjs", import.meta.url), "utf8");
  const enforced = /const csp = \[([\s\S]*?)\]\.join/.exec(cfg)?.[1] || "";
  const reportOnly = /const cspReportOnly = \[([\s\S]*?)\]\.join/.exec(cfg)?.[1] || "";
  assert.ok(enforced && reportOnly, "the two policies could not be read out of next.config.mjs");

  const lines = (block) => block.split("\n").map((l) => l.trim().replace(/^[`"]|[`",]+$/g, "")).filter(Boolean).filter((l) => !l.startsWith("//"));
  const a = lines(enforced), b = lines(reportOnly).filter((l) => !l.startsWith("report-uri"));
  const onlyInEnforced = a.filter((l) => !b.includes(l));
  const onlyInReportOnly = b.filter((l) => !a.includes(l));
  assert.equal(onlyInEnforced.length, 1, `expected one differing directive, got: ${onlyInEnforced.join(" | ")}`);
  assert.equal(onlyInReportOnly.length, 1, `expected one differing directive, got: ${onlyInReportOnly.join(" | ")}`);
  assert.match(onlyInEnforced[0], /script-src/);
  assert.match(onlyInEnforced[0], /'unsafe-inline'/, "the enforced policy no longer allows inline script — then the report-only one is pointless");
  assert.doesNotMatch(onlyInReportOnly[0], /'unsafe-inline'/, "the report-only policy still allows inline script, so it tests nothing");
  // And it names where reports go, or nothing is ever learned.
  assert.match(reportOnly, /report-uri \/api\/csp-report/);
});

test("the report endpoint takes a browser's word and gives nobody the summary", async () => {
  // THE POST MUST BE OPEN AND THE GET MUST NOT BE. A browser posts a violation
  // report with no credential of any kind, so demanding one means receiving
  // nothing and learning nothing; the summary, meanwhile, names the hosts and
  // pages this site loads, which is not public information.
  process.env.NODE_ENV = "test";
  csp.__resetCspReports();
  const route = await import("../src/app/api/csp-report/route.ts");
  const { NextRequest } = await import("next/server");

  const post = await route.POST(new NextRequest("https://www.marketwaros.com/api/csp-report", {
    method: "POST",
    headers: { "content-type": "application/csp-report", "x-forwarded-for": "198.51.100.7" },
    body: JSON.stringify(classic()),
  }));
  assert.equal(post.status, 204, "a browser's report was not accepted");
  assert.equal(await post.text(), "", "the reporting endpoint answered with a body");
  assert.equal(csp.violations().length, 1, "the report was accepted and then thrown away");

  // Unparseable, oversized and empty bodies are all still 204: an error status
  // teaches a browser to stop reporting, and that is the one failure mode that
  // silently ends the rollout.
  for (const body of ["not json at all", "x".repeat(17 * 1024), ""]) {
    const r = await route.POST(new NextRequest("https://www.marketwaros.com/api/csp-report", {
      method: "POST", headers: { "x-forwarded-for": "198.51.100.8" }, body,
    }));
    assert.equal(r.status, 204, `a ${body.length}-byte body got ${r.status}, which tells the browser to give up`);
  }
  assert.equal(csp.violations().length, 1, "junk was counted as a violation");

  const open = await route.GET(new NextRequest("https://www.marketwaros.com/api/csp-report"));
  assert.ok(open.status === 401 || open.status === 403, `the summary was served to an anonymous caller (${open.status})`);
  assert.equal((await open.json()).violations, undefined, "the refusal leaked the violation list");
});

test("the security.txt names a contact that exists, and says when it goes stale", async () => {
  // A security.txt is only worth serving if the contact reaches somebody. The
  // scanner that found this gap for us reports a missing one as LOW precisely
  // because a wrong one is worse than none.
  const { readFileSync, existsSync } = await import("node:fs");
  const txt = readFileSync(new URL("../public/.well-known/security.txt", import.meta.url), "utf8");
  const field = (name) => new RegExp(`^${name}:\\s*(.+)$`, "mi").exec(txt)?.[1]?.trim();

  const contact = field("Contact");
  assert.ok(contact, "no Contact field — the one field RFC 9116 requires");
  assert.match(contact, /^(https:\/\/|mailto:)/, "Contact must be an https URL or a mailto");
  if (contact.startsWith("https://")) {
    // IT POINTS AT ONE OF OUR OWN PAGES, SO THE PAGE HAS TO BE IN THIS REPO.
    const path = new URL(contact).pathname.replace(/^\/|\/$/g, "");
    assert.ok(
      existsSync(new URL(`../src/app/${path}/page.tsx`, import.meta.url)),
      `Contact points at /${path}, and this repository serves no such page`,
    );
  }

  const expires = field("Expires");
  assert.ok(expires, "no Expires field — RFC 9116 requires it");
  const when = new Date(expires);
  assert.ok(!Number.isNaN(when.getTime()), `Expires is not a date: ${expires}`);
  assert.ok(when.getTime() > Date.now(), `the security.txt expired on ${expires} — an expired one is ignored`);

  assert.match(field("Preferred-Languages") || "", /\ben\b/);
  assert.match(field("Preferred-Languages") || "", /\bfr\b/, "French is the premier translation and is not offered here");
  assert.equal(field("Canonical"), "https://www.marketwaros.com/.well-known/security.txt");
  // And no credential, address or phone number was invented to fill a field.
  assert.doesNotMatch(txt, /\b(?:password|secret|api[_-]?key)\b/i);
});
