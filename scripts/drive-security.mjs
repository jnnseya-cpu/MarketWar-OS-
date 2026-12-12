// PASTE A WEBSITE → WHAT AN ATTACKER WOULD FIND. Driven, through the real route.
//
//   npm run drive:security
//
// Two tiers and two controls, because a security scanner that reports every
// site as broken passes any one-sided test — and alarming output is
// indistinguishable from accurate output when there is nothing to compare it
// with. So this stands up TWO servers: one doing everything wrong and leaking
// the four files that matter most, and one doing it all properly. The same code
// path reads both, and the run fails if it cannot tell them apart.
//
// Hermetic: its own sockets on 127.0.0.1, no DNS, no keys, ~3 seconds. The
// route handler is imported and called directly rather than over a booted
// server, because `next start` forces NODE_ENV=production and the destination
// gate then refuses loopback — correctly, which is itself proven below.

import http from "node:http";

const { NextRequest } = await import("next/server");
const route = await import("../src/app/api/security-scan/route.ts");

let proven = 0, broken = 0;
const ok = (what, cond, detail = "") => {
  if (cond) { proven++; console.log(`  PROVEN  ${what}${detail ? ` — ${detail}` : ""}`); }
  else { broken++; console.log(`  BROKEN  ${what}${detail ? ` — ${detail}` : ""}`); }
};

const LEAKY_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="generator" content="WordPress 5.2.1"><title>Dave's Plumbing</title>
<script src="http://code.jquery.com/jquery-1.12.4.min.js"></script>
<script src="https://cdn.example.com/w.js"></script></head>
<body><img src="/wp-content/uploads/van.jpg"><form action="http://f.example.com/e"><input name="email"></form></body></html>`;

const TIGHT_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dave's Plumbing</title>
<script src="/assets/app.js"></script></head><body><form action="https://f.example.com/e"><input name="email"></form></body></html>`;

const TIGHT_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler);
  s.listen(0, "127.0.0.1", () => resolve({ s, origin: `http://127.0.0.1:${s.address().port}` }));
});

const leaky = await listen((req, res) => {
  const send = (b, st = 200, ct = "text/plain") => { res.writeHead(st, { "content-type": ct }); res.end(b); };
  if (req.url === "/.git/HEAD") return send("ref: refs/heads/main\n");
  if (req.url === "/.env") return send("DB_PASSWORD=hunter2\nSTRIPE_SECRET_KEY=sk_live_x\n");
  if (req.url === "/uploads/") return send("<title>Index of /uploads</title><h1>Index of /uploads</h1>", 200, "text/html");
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html", server: "Apache/2.4.29", "x-powered-by": "PHP/7.2.24", "set-cookie": "sessionid=abc; Path=/" });
    return res.end(LEAKY_HTML);
  }
  // A styled 200 for every other path — the soft-404 that a naive probe reads
  // as a hit on everything.
  return send("<h1>Page not found</h1>", 200, "text/html");
});

const tight = await listen((req, res) => {
  if (req.url === "/.well-known/security.txt") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("Contact: mailto:security@example.com\nExpires: 2027-01-01T00:00:00Z\n");
  }
  res.writeHead(req.url === "/" ? 200 : 404, TIGHT_HEADERS);
  res.end(req.url === "/" ? TIGHT_HTML : "<h1>not found</h1>");
});

const post = async (body) => {
  const res = await route.POST(new NextRequest("https://mw.test/api/security-scan", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
};

try {
  console.log("\n1. THE CATALOGUE, BEFORE ANYBODY PASTES AN ADDRESS");
  const cat = await (await route.GET()).json();
  ok("the checks it will run are published", cat.passive.checks >= 20, `${cat.passive.checks} checks, ${cat.deep.paths} deep paths, ${cat.platforms.length} platforms understood`);
  ok("the doctrine says what it does and does not do", /Nothing was exploited/.test(cat.doctrine));

  console.log("\n2. PASSIVE — any address, no account, no card");
  const weak = await post({ url: leaky.origin });
  const strong = await post({ url: tight.origin });
  ok("an open site and a hardened one are told apart", strong.body.scan.score > weak.body.scan.score + 25,
    `${weak.body.scan.score}/100 vs ${strong.body.scan.score}/100`);
  ok("the stack is identified from its own evidence", weak.body.scan.platform.platform === "wordpress",
    weak.body.scan.platform.evidence);
  ok("the deep tier is offered, not run", weak.body.deep.ran === false && weak.body.deep.offer.length > 50);
  const failing = weak.body.scan.findings.filter((f) => f.severity !== "ok" && f.severity !== "unknown");
  ok("every finding carries the attack, the cost and a fix", failing.every((f) => f.attack && f.costs && f.fix),
    `${failing.length} findings`);
  ok("the advice is WordPress advice", failing.some((f) => /\.htaccess|wp-content|functions\.php/.test(f.forPlatform || "")));

  console.log("\n3. DEEP — only on a site somebody confirmed is theirs");
  const deep = await post({ url: leaky.origin, authorisation: "own", deep: true });
  const hits = deep.body.deep.findings.filter((f) => f.severity !== "ok" && f.severity !== "unknown").map((f) => f.label);
  ok("the four things an attacker tries first are found", hits.length === 3 && hits.includes("Exposed .git directory") && hits.includes("Exposed environment file") && hits.includes("Directory listing"),
    hits.join(", "));
  ok("a soft-404 page is NOT read as a hit", hits.length === 3, `${deep.body.deep.requested.length} paths requested, ${hits.length} hits`);
  ok("the exposed secrets are ranked above the missing headers", deep.body.scan.findings[0].severity === "critical");
  ok("the headline leads with what is open", /tries first are open/.test(deep.body.headline), deep.body.headline);
  // THE NUMBERS DESCRIBE THE LIST THEY SIT ABOVE. The merged response once
  // carried the passive half's counts over both halves' findings, so the page
  // printed "13 of 16 checks measured, 16 to fix" — impossible, and only
  // visible once the result view was rendered with real output.
  const c = deep.body.scan.counts;
  ok("the counts describe the merged list, not half of it",
    c.checked === deep.body.scan.findings.length && c.measured <= c.checked
    && c.failed + c.warned + c.passed === c.measured,
    `${c.measured} of ${c.checked} measured, ${c.failed} serious, ${c.warned} lesser, ${c.passed} already right, ${c.unknown} unknown`);

  console.log("\n4. THE PROMPT FOR WHATEVER BUILT THE SITE");
  ok("one numbered instruction per finding, bounded", /^1\. /m.test(deep.body.agentPrompt) && /Do not change anything that is not on this list/.test(deep.body.agentPrompt),
    `${deep.body.agentPrompt.split("\n").filter((l) => /^\d+\. /.test(l)).length} instructions`);
  ok("it names the stack so the AI does not guess", /WordPress/.test(deep.body.agentPrompt));

  console.log("\n5. THE REFUSALS");
  const competitor = await post({ url: leaky.origin, authorisation: "competitor_public", deep: true });
  ok("a competitor address is refused outright", competitor.body.deep.ran === false && /refused outright/.test(competitor.body.deep.refusal));
  const priv = await post({ url: "http://169.254.169.254/latest/meta-data/" });
  ok("the cloud metadata service is refused", priv.status === 400 && /private network/i.test(priv.body.error));
  const scheme = await post({ url: "file:///etc/passwd" });
  ok("a non-web scheme is refused for the right reason", scheme.status === 400 && /http and https/i.test(scheme.body.error), scheme.body.error);
} finally {
  leaky.s.close(); tight.s.close();
}

console.log(`\n${proven} proven, ${broken} broken`);
process.exit(broken ? 1 : 0);
