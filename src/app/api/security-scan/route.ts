import { NextRequest, NextResponse } from "next/server";
import { securityScan } from "@/backend/security-scan";
import { securityProbe, PROBES, PROBE_LAW } from "@/backend/security-probe";
import { SECURITY_COPY, SCAN_DOCTRINE } from "@/shared/security-copy";
import { PLATFORM_LABEL, CAN_SET_HEADERS } from "@/shared/site-platform";
import { rateLimit, clientKey, requireAuth } from "@/backend/guard";
import type { Authorisation } from "@/backend/siteraid";

// PASTE A WEBSITE → WHAT AN ATTACKER WOULD FIND, AND HOW TO CLOSE IT.
//
// GET                              → everything this checks, before you run it
// POST { url }                     → the passive scan. No account, no card.
// POST { url, authorisation, deep } → plus the paths an attacker tries first,
//                                     on a site you have confirmed is yours.
//
// FREE AND UNMETERED, deliberately and for the same reason the website audit
// is: no provider is called, every sentence in the output is written down in
// `shared/security-copy.ts`, and the arithmetic is ours. Charging for it would
// take the one thing this platform can put in front of a stranger and put a
// card form in front of it. Rate-limited instead, because free is not the same
// as unlimited.
//
// THE TWO TIERS ARE NOT A PRICING TRICK. The passive tier reads what the site
// serves every visitor and runs for anybody. The deep tier requests paths the
// owner never published, which is not something to fire at a site somebody
// does not own — so it needs a signed-in account AND a declaration of
// ownership, checked by the gate `siteraid` has used since it was written.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The deep tier is ten serialised requests with a deliberate pause between
// them, so it needs real headroom. Without a stated ceiling the host kills it
// at ~10s and answers HTML — §185, which cost this platform 35 consecutive
// Stripe deliveries.
export const maxDuration = 60;

const OWNS: Authorisation[] = ["own", "manage", "have_permission"];

export async function GET() {
  // THE CATALOGUE, PUBLISHED. Printing the list is only possible when the list
  // is real, which is exactly why it is worth printing — and it is the honest
  // way to answer "what will this actually look at?" before somebody pastes
  // their address in.
  const checks = Object.entries(SECURITY_COPY).map(([label, c]) => ({
    label, area: c.area, weight: c.weight,
    attack: c.attack, costs: c.costs,
    platforms: Object.keys(c.platform || {}),
    hasPrompt: Boolean(c.prompt),
  }));
  return NextResponse.json({
    service: "MarketWar OS — website security scan",
    doctrine: SCAN_DOCTRINE,
    passive: { checks: checks.length, note: "Runs on any address, with no account and no card." },
    deep: {
      paths: PROBES.reduce((n, p) => n + p.paths.length, 0),
      probes: PROBES.map((p) => ({ label: p.label, paths: p.paths })),
      law: PROBE_LAW,
      note: "Only on a site you confirm you own or manage, and only for a signed-in account.",
    },
    platforms: Object.entries(PLATFORM_LABEL).map(([id, label]) => ({ id, label, canSetHeaders: CAN_SET_HEADERS[id as keyof typeof CAN_SET_HEADERS] })),
    checks,
  });
}

export async function POST(req: NextRequest) {
  // Tighter than the audit's: a scan is two requests minimum and ten more on
  // the deep tier.
  const rl = rateLimit(clientKey(req, "security-scan"), 10, 60_000, Date.now());
  if (!rl.ok) return NextResponse.json({ error: "Rate limit exceeded", retryAfterSec: rl.retryAfterSec }, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }); }
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");

  const url = str("url");
  if (!url) return NextResponse.json({ error: "Paste a website address to scan." }, { status: 400 });

  let scan;
  try {
    scan = await securityScan(url);
  } catch (e) {
    // A socket to somebody else's server gets its own catch rather than being
    // allowed to answer HTML from a 500.
    return NextResponse.json({ error: `The site could not be read: ${e instanceof Error ? e.message : "unknown error"}` }, { status: 502 });
  }
  if (!scan.ok) return NextResponse.json({ error: scan.error, scan }, { status: 400 });

  const wantsDeep = body.deep === true || Boolean(str("authorisation"));
  if (!wantsDeep) {
    return NextResponse.json({
      scan,
      deep: {
        ran: false,
        offer: "The checks an attacker actually tries first — an exposed .git directory, a readable .env, a database backup in the webroot, directory listing, phpinfo — are not run against an address we cannot confirm you own. Re-run with authorisation: \"own\" (signed in) and they will be.",
        paths: PROBES.reduce((n, p) => n + p.paths.length, 0),
      },
      charged: false,
    });
  }

  // THE DEEP TIER NEEDS AN ACCOUNT AS WELL AS A DECLARATION. The declaration is
  // what makes it authorised; the account is what makes it attributable.
  const auth = await requireAuth(req);
  if (!auth.ok) {
    return NextResponse.json({
      scan,
      deep: { ran: false, refusal: `The deep checks request paths your site never published, so they run for a signed-in account only: ${auth.error}` },
      charged: false,
    }, { status: 200 });
  }

  const authorisation = str("authorisation") as Authorisation;
  if (!OWNS.includes(authorisation)) {
    return NextResponse.json({
      scan,
      deep: {
        ran: false,
        refusal: "Confirm the basis first: authorisation must be \"own\", \"manage\" or \"have_permission\". A competitor address is refused outright rather than scanned more gently — requesting paths somebody never published is not competitive analysis.",
      },
      charged: false,
    }, { status: 200 });
  }

  let probe;
  try {
    probe = await securityProbe(scan.finalUrl || url, { authorisation, platform: scan.platform.platform });
  } catch (e) {
    return NextResponse.json({ scan, deep: { ran: false, refusal: `The deep checks could not run: ${e instanceof Error ? e.message : "unknown error"}` }, charged: false });
  }

  // ONE REPORT, ONE ORDER. The two tiers are merged by severity so the reader
  // is not asked to compare two lists — and an exposed .env outranks a missing
  // Referrer-Policy by a distance that must be visible.
  const all = [...scan.findings, ...probe.findings];
  // Unknown sits below every real finding and above the passes, because "we
  // could not check this" is an action for the reader and a pass is not.
  const rank = (s: string) => (s === "critical" ? 0 : s === "high" ? 1 : s === "medium" ? 2 : s === "low" ? 3 : s === "unknown" ? 4 : 5);
  all.sort((a, b) => rank(a.severity) - rank(b.severity) || b.weight - a.weight);

  const deepFails = probe.findings.filter((f) => f.severity !== "ok");
  const prompts = all.filter((f) => f.severity !== "ok" && f.prompt).map((f) => f.prompt as string);

  // THE COUNTS HAVE TO DESCRIBE THE LIST THEY ARE PRINTED ABOVE.
  //
  // `scan.counts` describes the passive half only, and this response replaces
  // `scan.findings` with both halves merged — so the page printed "13 of 16
  // checks measured · 16 to fix", which is arithmetically impossible and was
  // visible the first time the result view was rendered with real output. One
  // list, one set of numbers over it.
  const measured = all.filter((f) => f.measured);
  const counts = {
    checked: all.length,
    measured: measured.length,
    failed: measured.filter((f) => f.severity === "critical" || f.severity === "high").length,
    warned: measured.filter((f) => f.severity === "medium" || f.severity === "low").length,
    passed: measured.filter((f) => f.severity === "ok").length,
    unknown: all.length - measured.length,
  };

  return NextResponse.json({
    scan: { ...scan, findings: all, counts },
    deep: { ran: probe.ok, ...probe },
    // Rebuilt over both tiers, because the first version only knew about the
    // passive half and the deep findings are the ones most worth handing to
    // whatever built the site.
    //
    // AND IT COUNTS WHAT IT LISTS. The first real run — against marketwaros.com
    // itself — said "4 issue(s) were found" above three numbered instructions.
    // The count included an UNKNOWN finding (subresource integrity, on a page
    // with no third-party scripts to pin), which is neither a pass nor a
    // problem and has no fix to hand anybody. A prompt whose own arithmetic is
    // wrong invites the model reading it to go looking for a fourth thing that
    // does not exist.
    agentPrompt: prompts.length
      ? [
          `The website ${scan.finalUrl || url} was security-scanned and ${all.filter((f) => f.severity !== "ok" && f.severity !== "unknown").length} issue(s) were found. It is built with ${scan.platform.label}${scan.platform.edge !== "none" ? ` behind ${scan.platform.edge}` : ""}. Fix them in this order, smallest change first, and show me the diff for each before moving on.`,
          "",
          ...prompts.map((p, i) => `${i + 1}. ${p}`),
          "",
          "Do not change anything that is not on this list. If a fix cannot be made in this codebase because the hosting platform controls it, say so instead of writing code that will not take effect.",
        ].join("\n")
      : "",
    headline: deepFails.length
      ? `${deepFails.length} thing(s) an attacker tries first are open on this site. Those come before anything else on the list.`
      : `Nothing an attacker tries first is open. ${probe.requested.length} path(s) were checked.`,
    charged: false,
  });
}
