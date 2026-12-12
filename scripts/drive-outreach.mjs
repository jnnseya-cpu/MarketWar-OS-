// A LIST OF BUSINESSES → A LIST OF DRAFTS TO READ. Driven, through the route.
//
//   npm run drive:outreach
//
// The whole diagnosis of this platform is that one message has ever been sent
// in eight months, and a tool that drafts one at a time keeps it that way. This
// walks the batch path the way the owner would: several addresses in, several
// drafts out, with the ones deliberately left alone named and explained.
//
// FOUR SERVERS, because the interesting cases are the refusals. A broken site
// gets a message; a site our own audit scores well gets none; a site that is
// well built but whose domain anybody can forge invoices from DOES get one, and
// the security finding leads it; and a site that does not answer is reported as
// unreadable rather than quietly dropped.
//
// Hermetic: its own sockets, no DNS, no keys. The route handler is called
// directly because `next start` forces NODE_ENV=production and the destination
// gate then refuses loopback — correctly.

import http from "node:http";

const { NextRequest } = await import("next/server");
const route = await import("../src/app/api/acquisition/route.ts");
const { BATCH_CAP } = await import("../src/backend/audit-outreach.ts");

let proven = 0, broken = 0;
const ok = (what, cond, detail = "") => {
  if (cond) { proven++; console.log(`  PROVEN  ${what}${detail ? ` — ${detail}` : ""}`); }
  else { broken++; console.log(`  BROKEN  ${what}${detail ? ` — ${detail}` : ""}`); }
};

const page = (over = {}) => `<!doctype html><html lang="${over.lang || "en"}"><head><meta charset="utf-8">
${over.viewport === false ? "" : '<meta name="viewport" content="width=device-width, initial-scale=1">'}
${over.title === false ? "" : `<title>${over.title || "Dave's Plumbing — emergency plumber in Leeds"}</title>`}
${over.desc === false ? "" : '<meta name="description" content="Emergency plumbing across Leeds and Bradford, seven days a week, with no call-out charge and a one-hour response on burst pipes and boiler failures.">'}
</head><body><h1>${over.h1 || "Emergency plumber in Leeds"}</h1>
<p>${(over.body || "We cover Leeds, Bradford and Wakefield for burst pipes, boiler breakdowns and bathroom installations. ").repeat(over.repeat ?? 12)}</p>
<a href="/contact">Contact us</a><a href="tel:+441130000000">0113 000 0000</a>
</body></html>`;

const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler);
  s.listen(0, "127.0.0.1", () => resolve({ s, origin: `http://127.0.0.1:${s.address().port}` }));
});

// 1. A badly built site: no title, no description, no viewport, thin content.
const bad = await listen((_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(page({ title: false, desc: false, viewport: false, repeat: 1 })); });
// 2. A well-built one, with every header right.
const good = await listen((_q, r) => {
  r.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
    "x-frame-options": "DENY", "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin", "permissions-policy": "camera=()",
  });
  r.end(page());
});
// 3. One that never answers.
const dead = await listen((_q, r) => { r.destroy(); });

const post = async (body) => {
  const res = await route.POST(new NextRequest("https://mw.test/api/acquisition", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
};

try {
  console.log("\n1. ONE ADDRESS, THE WAY IT WORKED BEFORE");
  const single = await post({ brandId: "brand-drive", action: "draft", url: bad.origin, fromName: "JNN" });
  ok("a badly built site gets a drafted message", single.body.draft?.ok === true,
    single.body.draft?.ok ? `subject: ${single.body.draft.subject}` : single.body.draft?.reason);
  ok("the prospect is recorded as identified, not contacted", single.body.prospect?.stage === "identified",
    `stage: ${single.body.prospect?.stage}`);
  ok("the response says plainly that nothing was sent", single.body.sent === false && /not sent/i.test(single.body.note));

  console.log("\n2. A LIST, WHICH IS THE POINT");
  const batch = await post({
    brandId: "brand-drive", action: "draft-batch", fromName: "JNN",
    urls: [bad.origin, good.origin, dead.origin],
  });
  const c = batch.body.counts;
  ok("every address is accounted for", c.asked === 3 && c.drafted + c.refused + c.failed + c.notReached === 3,
    JSON.stringify(c));
  ok("the broken site is drafted", c.drafted >= 1);
  // AN ADDRESS WE WILL NOT WRITE TO IS NAMED, WITH ITS REASON. The dead server
  // is the case: `crawlSite` returns ok:false rather than throwing, so it is a
  // REFUSAL carrying the crawler's own sentence — not an exception, and never
  // a silent drop. My first version of this asserted `failed === 1` and was
  // wrong about correct behaviour; `failed` is only for a thrown error.
  const deadEntry = batch.body.refused.find((r) => r.url === dead.origin);
  ok("an unreadable address is refused by name, with the crawler's own reason",
    Boolean(deadEntry) && /could not be read/i.test(deadEntry.reason), deadEntry?.reason?.slice(0, 80));
  ok("nothing is silently dropped", c.drafted + c.refused + c.failed + c.notReached === c.asked);
  ok("nothing was sent", batch.body.sent === false);

  console.log("\n3. THE SECURITY SCAN SHARPENS IT");
  const withScan = await post({
    brandId: "brand-drive", action: "draft-batch", fromName: "JNN", security: true,
    urls: [good.origin],
  });
  // The hardened server sets every header, so on a loopback address with no DNS
  // the only serious finding available is HTTPS — which is exactly the point:
  // a site our audit scores well still has something true and urgent to say.
  const drafted = withScan.body.drafted[0];
  ok("a good website with a serious security finding is still worth telling",
    Boolean(drafted?.draft?.ok), drafted?.draft?.ok ? drafted.draft.subject : withScan.body.refused[0]?.reason?.slice(0, 90));
  if (drafted?.draft?.ok) {
    ok("the security finding leads the message", drafted.draft.points[0].area !== "SEO",
      `${drafted.draft.points[0].label} (${drafted.draft.points[0].area})`);
    ok("the opening line says exactly what was read",
      /what your site serves any visitor, plus your public DNS records/.test(drafted.draft.body));
    ok("nothing the authorised tier could find is mentioned",
      !/\.git|\.env|backup|phpinfo|directory listing/i.test(drafted.draft.body));
  }

  console.log("\n4. THE BOUNDS, AND IT SAYS WHERE IT STOPPED");
  const over = await post({
    brandId: "brand-drive", action: "draft-batch", fromName: "JNN",
    urls: Array.from({ length: BATCH_CAP + 4 }, () => good.origin),
  });
  ok("a list longer than the cap is truncated and SAYS so",
    over.body.counts.asked === BATCH_CAP + 4 && over.body.counts.attempted <= BATCH_CAP && /past the \d+ this call accepts/.test(over.body.note),
    `asked ${over.body.counts.asked}, attempted ${over.body.counts.attempted}`);
  const empty = await post({ brandId: "brand-drive", action: "draft-batch", urls: [] });
  ok("an empty list is refused with a reason", empty.status === 400 && /urls/.test(empty.body.error));
  const bogus = await post({ brandId: "brand-drive", action: "nonsense" });
  ok("an unknown action names the real ones", bogus.status === 400 && /draft-batch/.test(bogus.body.error));

  console.log("\n5. IT CANNOT BE POINTED AT A PRIVATE ADDRESS");
  const priv = await post({ brandId: "brand-drive", action: "draft", url: "http://169.254.169.254/" });
  ok("the metadata service is refused", priv.body.draft?.ok === false && /private network/i.test(priv.body.draft.reason || priv.body.audit?.error || ""),
    (priv.body.audit?.error || "").slice(0, 70));
} finally {
  bad.s.close(); good.s.close(); dead.s.close();
}

console.log(`\n${proven} proven, ${broken} broken`);
process.exit(broken ? 1 : 0);
