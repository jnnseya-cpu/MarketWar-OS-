import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

// ---------------------------------------------------------------------------
// THE SECURITY SCAN, DRIVEN AGAINST TWO REAL SERVERS.
//
// Owner's brief: paste a website, get a deep security and vulnerability dive,
// with how to fix each thing, the prompt to hand an AI builder, and advice that
// depends on whether it is WordPress, PHP, Flutter or something else.
//
// A SCANNER NEEDS A CONTROL OR IT PROVES NOTHING. One that reports every site
// as broken passes any single-sided test, and that is the commonest failure in
// this class of tool — alarming output is indistinguishable from accurate
// output when there is nothing to compare it against. So every test here runs
// against a PAIR: a deliberately insecure site and a hardened one, served from
// real sockets, with the same code path reading both.
// ---------------------------------------------------------------------------

const { securityScan, checkHeaders, checkCookies, checkHtml, checkEmailAuth } = await import("../src/backend/security-scan.ts");
const { detectPlatform } = await import("../src/shared/site-platform.ts");
const { SECURITY_COPY } = await import("../src/shared/security-copy.ts");

/** A site doing everything wrong, and announcing what it is while it does it. */
const INSECURE_HTML = `<!doctype html><html lang="en"><head>
  <meta charset="utf-8"><meta name="generator" content="WordPress 5.2.1">
  <title>Dave's Plumbing</title>
  <link rel="stylesheet" href="http://cdn.example.com/theme.css">
  <script src="http://code.jquery.com/jquery-1.12.4.min.js"></script>
  <script src="https://cdn.example.com/widget.js"></script>
  </head><body>
  <img src="/wp-content/uploads/van.jpg" alt="van">
  <form action="http://forms.example.com/enquiry" method="post"><input name="email"><button>Send</button></form>
  </body></html>`;

/** The same page, done properly. */
const SECURE_HTML = `<!doctype html><html lang="en"><head>
  <meta charset="utf-8"><title>Dave's Plumbing</title>
  <script src="/assets/app.js"></script>
  <script src="https://cdn.example.com/widget.js" integrity="sha384-abc" crossorigin="anonymous"></script>
  </head><body>
  <form action="https://forms.example.com/enquiry" method="post"><input name="email"><button>Send</button></form>
  </body></html>`;

/** A plain, well-formed page: the scan has something real to read, and nothing to shout about. */
const HARDENED_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A site</title></head><body><p>Hello.</p></body></html>`;

const HARDENED_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy": "default-src 'self'; script-src 'self' https://cdn.example.com; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

/** No DNS in this container, so email auth is injected rather than skipped. */
const noRecords = async () => ({ answers: [], resolved: true });
const withRecords = (records) => async (name) => ({
  answers: (records[name] || []).map((data) => ({ data })), resolved: true,
});

test("an insecure site and a hardened one are told apart, and the gap is the whole point", async () => {
  const bad = await serve((req, res) => {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "server": "Apache/2.4.29",
      "x-powered-by": "PHP/7.2.24",
      "set-cookie": "sessionid=abc123; Path=/",
    });
    res.end(INSECURE_HTML);
  });
  const good = await serve((req, res) => {
    if (req.url === "/.well-known/security.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("Contact: mailto:security@example.com\nExpires: 2027-01-01T00:00:00Z\n");
    }
    res.writeHead(200, HARDENED_HEADERS);
    res.end(SECURE_HTML);
  });

  try {
    const weak = await securityScan(bad.origin, { skipDns: true });
    const strong = await securityScan(good.origin, { skipDns: true });

    assert.equal(weak.ok, true, `the insecure site could not be scanned: ${weak.error}`);
    assert.equal(strong.ok, true, `the hardened site could not be scanned: ${strong.error}`);

    // THE CONTROL. If these two scored the same, nothing below would mean
    // anything — that is the whole reason both servers exist.
    assert.ok(strong.score > weak.score + 25,
      `the scan cannot tell a hardened site from an open one: ${weak.score} vs ${strong.score}`);

    const failedOn = (s) => s.findings.filter((f) => f.severity !== "ok" && f.measured).map((f) => f.label);
    const weakFails = failedOn(weak);
    for (const expected of [
      "HSTS", "Content-Security-Policy", "Clickjacking protection", "MIME sniffing protection",
      "Referrer-Policy", "Permissions-Policy", "Technology version disclosure",
      "Cookie flags", "Outdated front-end library", "Insecure form target", "security.txt",
    ]) {
      assert.ok(weakFails.includes(expected), `the open site was not flagged for ${expected} — found: ${weakFails.join(", ")}`);
    }

    // And the hardened one is not nagged about what it already did.
    const strongFails = failedOn(strong);
    for (const quiet of ["HSTS", "Content-Security-Policy", "Clickjacking protection", "MIME sniffing protection", "Referrer-Policy", "Permissions-Policy", "security.txt", "Cookie flags"]) {
      assert.ok(!strongFails.includes(quiet), `a site that sets ${quiet} correctly was flagged for it anyway`);
    }
  } finally {
    bad.server.close(); good.server.close();
  }
});

test("every failing finding carries the attack, the cost, the fix and a prompt", async () => {
  const bad = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html", "server": "Apache/2.4.29" });
    res.end(INSECURE_HTML);
  });
  try {
    const scan = await securityScan(bad.origin, { skipDns: true });
    const failed = scan.findings.filter((f) => f.severity !== "ok" && f.measured);
    assert.ok(failed.length >= 8, `only ${failed.length} findings on a deliberately broken site`);

    for (const f of failed) {
      assert.ok(f.attack, `${f.label} does not say what an attacker does with it`);
      assert.ok(f.costs, `${f.label} does not say what it costs`);
      assert.ok(f.fix, `${f.label} has no fix`);
      // WRITTEN DOWN, NOT GENERATED. The report may only use sentences that
      // exist in the repository, or it can invent a vulnerability.
      assert.equal(f.attack, SECURITY_COPY[f.label].attack, `${f.label}'s attack sentence was rewritten at runtime`);
      assert.equal(f.costs, SECURITY_COPY[f.label].costs, `${f.label}'s cost sentence was rewritten at runtime`);
    }

    // The combined prompt names the platform and carries one numbered
    // instruction per failing finding that has one.
    const withPrompts = failed.filter((f) => f.prompt).length;
    assert.ok(withPrompts >= 6, `only ${withPrompts} findings carry a prompt`);
    assert.match(scan.agentPrompt, /WordPress/, "the agent prompt does not say what the site is built with");
    assert.match(scan.agentPrompt, /^1\. /m, "the agent prompt is not a numbered list of fixes");
    assert.match(scan.agentPrompt, /Do not change anything that is not on this list/,
      "the agent prompt does not bound what the AI may touch");
  } finally { bad.server.close(); }
});

test("THE FIX IS THE ONE THAT APPLIES — WordPress, Next.js and a hosted builder differ", async () => {
  const page = (html, headers = {}) => async (req, res) => {
    res.writeHead(200, { "content-type": "text/html", ...headers });
    res.end(html);
  };
  const wp = await serve(page(`<html lang="en"><head><meta name="generator" content="WordPress 6.5"></head><body><img src="/wp-content/x.png"></body></html>`));
  const next = await serve(page(`<html lang="en"><head><script src="/_next/static/chunks/main.js"></script></head><body><div id="__NEXT_DATA__"></div></body></html>`));
  const wix = await serve(page(`<html lang="en"><head><script src="https://static.parastorage.com/x.js"></script></head><body></body></html>`));

  try {
    const [a, b, c] = await Promise.all([
      securityScan(wp.origin, { skipDns: true }),
      securityScan(next.origin, { skipDns: true }),
      securityScan(wix.origin, { skipDns: true }),
    ]);
    assert.equal(a.platform.platform, "wordpress", a.platform.evidence);
    assert.equal(b.platform.platform, "nextjs", b.platform.evidence);
    assert.equal(c.platform.platform, "wix", c.platform.evidence);

    const cspOf = (s) => s.findings.find((f) => f.label === "Content-Security-Policy");
    assert.match(cspOf(a).forPlatform, /\.htaccess|headers plugin/i, "WordPress was given advice it cannot use");
    assert.match(cspOf(b).forPlatform, /next\.config|middleware/i, "Next.js was given advice it cannot use");

    // AND THE HONEST ONE. On a hosted builder the owner cannot set headers at
    // all, so the report must say so instead of repeating an instruction that
    // will send them to a support chat that says no.
    assert.equal(cspOf(c).notYours, true, "a Wix site was told to set a header it cannot set");
    assert.match(cspOf(c).forPlatform, /Not settable/i);
    assert.equal(c.platform.canSetHeaders, false);
  } finally { wp.server.close(); next.server.close(); wix.server.close(); }
});

test("no DMARC is reported as the invoice fraud it is, and p=none is not protection", async () => {
  const none = await checkEmailAuth("example.com", noRecords);
  const dmarc = none.find((r) => r.label === "DMARC");
  assert.equal(dmarc.ok, false);
  assert.equal(dmarc.measured, true);
  assert.match(dmarc.detail, /No DMARC record at all/);
  assert.match(SECURITY_COPY.DMARC.attack, /invoice/i, "the DMARC copy must name what actually happens");

  // PUBLISHED BUT NOT ENFORCING. "You have DMARC" is what a business is told
  // right before the forged invoice lands anyway.
  const monitoring = await checkEmailAuth("example.com", withRecords({
    "example.com": ["v=spf1 include:_spf.example.net -all"],
    "_dmarc.example.com": ["v=DMARC1; p=none; rua=mailto:r@example.com"],
  }));
  const weak = monitoring.find((r) => r.label === "DMARC");
  assert.equal(weak.ok, false, "p=none was accepted as protection");
  assert.match(weak.detail, /only collects reports/i);
  assert.equal(monitoring.find((r) => r.label === "SPF").ok, true);

  const enforcing = await checkEmailAuth("example.com", withRecords({
    "example.com": ["v=spf1 -all"],
    "_dmarc.example.com": ["v=DMARC1; p=reject; rua=mailto:r@example.com"],
  }));
  assert.equal(enforcing.find((r) => r.label === "DMARC").ok, true);
});

test("a policy that allows inline script is reported as weak, not as present", () => {
  const strict = checkHeaders({ "content-security-policy": "default-src 'self'" }, "https://x.test/");
  assert.equal(strict.find((r) => r.label === "Content-Security-Policy").ok, true);

  const lax = checkHeaders({ "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'" }, "https://x.test/");
  const f = lax.find((r) => r.label === "Content-Security-Policy");
  assert.equal(f.ok, false, "a policy allowing 'unsafe-inline' was passed as protection");
  assert.match(f.detail, /unsafe-inline/);

  const evil = checkHeaders({ "content-security-policy": "script-src 'self' 'unsafe-eval'" }, "https://x.test/");
  assert.equal(evil.find((r) => r.label === "Content-Security-Policy").ok, false);
});

test("what cannot be measured is never scored as a pass or a failure", async () => {
  // An http page cannot have mixed content, and a page with no scripts cannot
  // have an outdated library. Those are UNKNOWN, not clean — the audit's own
  // doctrine, because the two want opposite actions.
  const plain = checkHtml("<html lang=\"en\"><body><p>hello</p></body></html>", "http://x.test/");
  const mixed = plain.find((r) => r.label === "Mixed content");
  assert.equal(mixed.measured, false, "mixed content was 'measured' on a page that is not https");

  const dns = await checkEmailAuth("example.com", async () => ({ answers: [], resolved: false }));
  for (const r of dns) assert.equal(r.measured, false, `${r.label} was scored from a DNS lookup that did not resolve`);
  for (const r of dns) assert.match(r.detail, /not checked/i);
});

test("cookie flags are read per cookie, and a site with no cookies is not penalised", () => {
  const bare = checkCookies(["sessionid=abc; Path=/"]);
  assert.equal(bare.ok, false);
  assert.match(bare.detail, /Secure, HttpOnly, SameSite/);

  const partial = checkCookies(["a=1; Secure; HttpOnly; SameSite=Lax", "b=2; Secure"]);
  assert.equal(partial.ok, false);
  assert.match(partial.detail, /1 of 2/);
  assert.match(partial.detail, /b \(missing HttpOnly, SameSite\)/);

  const good = checkCookies(["a=1; Secure; HttpOnly; SameSite=Strict"]);
  assert.equal(good.ok, true);

  const none = checkCookies([]);
  assert.equal(none.ok, true);
  assert.match(none.detail, /nothing to misconfigure/);
});

test("IT CANNOT BE POINTED AT A PRIVATE ADDRESS — the same gate as the public audit", async () => {
  for (const target of [
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/admin",
    "http://metadata.google.internal/",
    "file:///etc/passwd",
  ]) {
    const scan = await securityScan(target, { skipDns: true });
    assert.equal(scan.ok, false, `the scanner fetched ${target}`);
    assert.match(scan.error, /private network|http and https|website address/i,
      `${target} was refused for the wrong reason: ${scan.error}`);
    assert.equal(scan.findings.length, 0, "a refused scan still produced findings");
  }
});

test("the platform verdict names the evidence it was decided by", () => {
  const cases = [
    [`<meta name="generator" content="WordPress 6.5">`, {}, "wordpress"],
    [`<script src="/_next/static/a.js"></script>`, {}, "nextjs"],
    [`<script src="main.dart.js"></script>`, {}, "flutter"],
    [`<link href="https://cdn.shopify.com/s/x.css">`, {}, "shopify"],
    [`<p>plain</p>${"x".repeat(300)}`, {}, "static"],
    ["", { "x-powered-by": "PHP/8.2.1" }, "php"],
  ];
  for (const [html, headers, expected] of cases) {
    const v = detectPlatform(html, headers);
    assert.equal(v.platform, expected, `${expected} was read as ${v.platform}`);
    assert.ok(v.evidence, `${expected} was decided with no evidence recorded`);
  }
  // A version the site publishes about itself is both a finding and a fact.
  const wp = detectPlatform(`<meta name="generator" content="WordPress 5.2.1">`, {});
  assert.equal(wp.version, "5.2.1");
  assert.match(wp.versionFrom, /generator/);
  // And the CDN in front is identified separately from the stack.
  const cf = detectPlatform(`<p>x</p>${"y".repeat(300)}`, { "cf-ray": "abc", server: "cloudflare" });
  assert.equal(cf.edge, "cloudflare");
});

// ---------------------------------------------------------------------------
// THE AUTHORISED TIER. These request paths the owner never published, which is
// the most useful check in the feature and the one that must never fire at
// somebody else's site. The gate is `siteraid.authoriseIngestion`, reused
// rather than reinvented.
// ---------------------------------------------------------------------------
const { securityProbe, PROBES, GIVE_UP_AFTER, PROBE_LAW } = await import("../src/backend/security-probe.ts");

/** A site leaking the four things that matter most. */
async function leakySite() {
  return serve((req, res) => {
    const send = (body, status = 200, type = "text/plain") => {
      res.writeHead(status, { "content-type": type });
      res.end(body);
    };
    if (req.url === "/.git/HEAD") return send("ref: refs/heads/main\n");
    if (req.url === "/.env") return send("DB_PASSWORD=hunter2\nSTRIPE_SECRET_KEY=sk_live_x\n");
    if (req.url === "/backup.sql") return send("-- MySQL dump 10.13\nCREATE TABLE customers (id int);\n");
    if (req.url === "/uploads/") return send("<html><head><title>Index of /uploads</title></head><body><h1>Index of /uploads</h1></body></html>", 200, "text/html");
    // Everything else: a styled 200 "not found", which is what most real sites
    // do and what a naive probe would read as a hit on every path.
    return send("<html><body><h1>Page not found</h1><p>Try the menu.</p></body></html>", 200, "text/html");
  });
}

test("the deep tier finds what an attacker tries first, and a friendly 404 page is not a hit", async () => {
  const site = await leakySite();
  try {
    const r = await securityProbe(site.origin, { authorisation: "own", platform: "wordpress", sleepFn: async () => {} });
    assert.equal(r.ok, true, r.refusal);

    const hits = r.findings.filter((f) => f.severity !== "ok").map((f) => f.label);
    for (const expected of ["Exposed .git directory", "Exposed environment file", "Exposed database backup", "Directory listing"]) {
      assert.ok(hits.includes(expected), `${expected} was not found — hits: ${hits.join(", ")}`);
    }

    // THE CONTROL THAT MATTERS MOST HERE. This server answers 200 with HTML for
    // every other path, so a probe that treated "200" as a hit would report
    // every single check as a critical finding. Four hits, not ten.
    assert.equal(hits.length, 4, `a soft-404 page was read as a hit: ${hits.join(", ")}`);
    assert.ok(r.findings.some((f) => f.label === "phpinfo exposed" && f.severity === "ok"),
      "a path that answered a 200 HTML page was reported as exposed phpinfo");

    // Severity is real: an exposed .env is not a nit.
    const env = r.findings.find((f) => f.label === "Exposed environment file");
    assert.equal(env.severity, "critical");
    assert.match(env.attack, /plain text|database password/i);
    assert.match(env.fix, /rotate/i, "the fix must say the secrets are already published");
    assert.ok(env.prompt, "the finding carries no prompt for an AI builder");

    // And it says what it did, path by path — a customer must be able to see
    // exactly which requests were made against their own server.
    assert.ok(r.requested.includes("/.git/HEAD"));
    assert.ok(r.requested.length >= 10, `only ${r.requested.length} paths requested`);
    assert.equal(r.stoppedEarly, false);
  } finally { site.server.close(); }
});

test("A COMPETITOR ADDRESS IS REFUSED OUTRIGHT, not scanned more gently", async () => {
  const site = await leakySite();
  try {
    for (const authorisation of ["competitor_public", undefined, "", "guess"]) {
      const r = await securityProbe(site.origin, { authorisation, sleepFn: async () => {} });
      assert.equal(r.ok, false, `authorisation "${authorisation}" was allowed to probe`);
      assert.equal(r.findings.length, 0);
      assert.deepEqual(r.requested, [], `authorisation "${authorisation}" made requests anyway`);
      assert.ok(r.refusal, "a refusal with no reason");
    }
    // The law says it in one sentence, so a future reader does not have to
    // infer it from the code.
    assert.match(PROBE_LAW, /competitor address is refused outright/i);
  } finally { site.server.close(); }
});

test("it stops itself when the server starts failing, and says it stopped", async () => {
  let hits = 0;
  const failing = await serve((req, res) => {
    hits++;
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("boom");
  });
  try {
    const r = await securityProbe(failing.origin, { authorisation: "own", sleepFn: async () => {} });
    assert.equal(r.ok, true);
    assert.equal(r.stoppedEarly, true, "it kept asking a server that was failing");
    assert.ok(hits <= GIVE_UP_AFTER + 1, `it made ${hits} requests against a failing server`);
    assert.match(r.note, /Stopped after/);
    // AND IT DOES NOT REPORT THE REST AS CLEAN. A run that stopped has not
    // checked the rest, and calling those clean is the worst thing this file
    // could do.
    const clean = r.findings.filter((f) => f.severity === "ok");
    assert.equal(clean.length, 0, "paths that were never requested were reported as clean");
  } finally { failing.server.close(); }
});

test("the deep tier cannot be pointed at a private address either", async () => {
  for (const target of ["http://169.254.169.254/", "http://10.1.2.3/", "file:///etc/passwd"]) {
    const r = await securityProbe(target, { authorisation: "own", sleepFn: async () => {} });
    assert.equal(r.ok, false, `the probe accepted ${target}`);
    assert.deepEqual(r.requested, []);
  }
});

test("only the probes that make sense for the stack are asked", async () => {
  const site = await leakySite();
  try {
    const wp = await securityProbe(site.origin, { authorisation: "own", platform: "wordpress", sleepFn: async () => {} });
    const shop = await securityProbe(site.origin, { authorisation: "own", platform: "shopify", sleepFn: async () => {} });
    assert.ok(wp.requested.includes("/wp-login.php"), "a WordPress site was not checked for an exposed login");
    assert.ok(!shop.requested.includes("/wp-login.php"), "a Shopify store was asked for wp-login.php");
    assert.ok(!shop.requested.includes("/xmlrpc.php"), "a Shopify store was asked for xmlrpc.php");
    // The fixed list is fixed: it comes from the module, never from a request.
    assert.ok(PROBES.every((p) => p.paths.every((path) => path.startsWith("/"))), "a probe path is not a fixed absolute path");
  } finally { site.server.close(); }
});

test("THE 'NO ACCOUNT' NUMBER IS THE NUMBER AN ANONYMOUS CALLER ACTUALLY GETS", async () => {
  // This page advertised "25 checks, no account" in its own og:title — the one
  // line that gets quoted when somebody shares the link — and it was false.
  // The number was DERIVED, not typed, which is exactly what made it
  // convincing: it came straight from SECURITY_COPY. But that registry holds
  // BOTH tiers, and nine of the checks in it request paths the site never
  // published, so they need a signed-in account and a declaration of ownership.
  //
  // Deriving a number correctly from the wrong set is still a false claim, and
  // it is the fifth time a count has gone wrong in this repository's own
  // selling copy.
  //
  // THE FIRST VERSION OF THIS TEST READ THE PAGE SOURCE, and a mutant walked
  // straight past it: the guard was textual, so breaking the behaviour while
  // leaving the text intact went unnoticed. So the claim is now checked against
  // what the ROUTE HANDS BACK to a caller with no credential at all.
  const { NextRequest } = await import("next/server");
  const route = await import("../src/app/api/security-scan/route.ts");
  const site = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(HARDENED_HTML);
  });

  try {
    const res = await route.POST(new NextRequest("https://mw.test/api/security-scan", {
      method: "POST",
      // DELIBERATELY NO authorization header, no cookie, nothing.
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.41" },
      body: JSON.stringify({ url: site.origin }),
    }));
    assert.equal(res.status, 200, "an anonymous caller was refused the free scan");
    const body = await res.json();

    const deepLabels = new Set(PROBES.map((p) => p.label));
    const free = Object.keys(SECURITY_COPY).length - deepLabels.size;

    assert.equal(body.scan.counts.checked, free,
      `the free scan ran ${body.scan.counts.checked} checks but the free tier is ${free} — one of the two is wrong, and the adverts quote the second`);
    assert.equal(body.deep.ran, false, "the deep tier ran for a caller who confirmed nothing");
    // AND THE REASON MUST BE THE OFFER, NOT A CREDENTIAL. A free scan that
    // answers "sign in" has not been refused politely, it has been withheld.
    assert.ok(body.deep.offer && !body.deep.refusal,
      `an anonymous caller was told to authenticate rather than offered the deep tier: ${JSON.stringify(body.deep)}`);
    // No deep check may appear in a result nobody authorised.
    for (const f of body.scan.findings) {
      assert.ok(!deepLabels.has(f.label), `the free scan returned the deep check "${f.label}"`);
    }

    // THE SUBTRACTION MUST STAY MEANINGFUL. Rename a probe so it no longer
    // matches its registry entry and the free count silently becomes the whole
    // catalogue again — the false claim returns with nothing in the diff to see.
    for (const label of deepLabels) {
      assert.ok(Object.keys(SECURITY_COPY).includes(label),
        `the probe label "${label}" is not in SECURITY_COPY, so the free/deep split counts it as free`);
    }

    // And the page must advertise that same number wherever it says "no account".
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(new URL("../src/app/security/page.tsx", import.meta.url), "utf8");
    assert.match(page, /const FREE_CHECKS = CHECKS - DEEP_CHECKS;/, "the free-tier count is no longer derived by subtraction");
    for (const line of page.split("\n")) {
      if (!/no account/i.test(line) || /^\s*\/\//.test(line)) continue;
      assert.doesNotMatch(line, /\$\{CHECKS\}/, `a "no account" claim quotes the whole catalogue: ${line.trim()}`);
    }
  } finally { site.server.close(); }
});
