import { NextRequest, NextResponse } from "next/server";
import { recordViolation, violations, verdict, MAX_KINDS, CSP_ROLLOUT_LAW } from "@/backend/csp-reports";
import { rateLimit, clientKey, requireAuth, cronAuthorised } from "@/backend/guard";

// WHERE BROWSERS SAY WHAT THE STRICT POLICY WOULD HAVE BLOCKED.
//
// POST — the browser's own violation report. Necessarily UNAUTHENTICATED: a
//        browser posts these with no credential and no session, so demanding
//        one would mean receiving nothing. It is rate-limited, size-capped,
//        writes to no database, and answers 204 with an empty body whatever
//        happens, because a reporting endpoint that talks back is a reporting
//        endpoint somebody will probe.
//
// GET  — the summary, for the person deciding whether to enforce. Gated like
//        the other diagnostics: a platform admin, or the scheduler bearer.
//
// NOTHING IS PERSISTED. `backend/csp-reports.ts` explains why in full; the
// short version is that an open route that writes to the database is exactly
// what `check:exposure` keeps at zero, and one diagnostic is not worth being
// the first exception.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A report is a few hundred bytes. Anything larger is not a report. */
const MAX_BODY = 16 * 1024;

export async function POST(req: NextRequest) {
  // Generous, because a single page load can legitimately produce several
  // reports, and tight enough that this cannot be used to spend our CPU.
  const rl = rateLimit(clientKey(req, "csp-report"), 240, 60_000, Date.now());
  if (!rl.ok) return new NextResponse(null, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });

  // READ THE BODY ONCE, CAPPED. A reporting endpoint is the easiest place in a
  // platform to send a very large body to, because it accepts them from
  // everybody by design.
  let raw = "";
  try {
    raw = await req.text();
  } catch { return new NextResponse(null, { status: 204 }); }
  if (raw.length > MAX_BODY) return new NextResponse(null, { status: 204 });

  try {
    const parsed: unknown = JSON.parse(raw);
    // The Reporting API posts an ARRAY of reports; the older `report-uri`
    // posts one object. Both arrive here and both are handled.
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list.slice(0, 20)) {
      if (item && typeof item === "object") recordViolation(item as Record<string, unknown>);
    }
  } catch { /* unparseable is not worth an answer either */ }

  // 204 ALWAYS. The browser does not read the body and an attacker should not
  // learn whether their report was understood.
  return new NextResponse(null, { status: 204 });
}

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req, { scope: "platform_admin" });
  const privileged = cronAuthorised(req).ok || (auth.ok && auth.enforced);
  if (!privileged) {
    return NextResponse.json({
      error: "The violation summary names the pages and hosts this site loads, so it is for a platform admin or the scheduler bearer.",
      law: CSP_ROLLOUT_LAW,
    }, { status: auth.ok ? 403 : auth.status });
  }

  const rows = violations();
  return NextResponse.json({
    service: "MarketWar OS — Content-Security-Policy rollout",
    verdict: verdict(),
    violations: rows,
    kept: `${rows.length} distinct violation(s) of at most ${MAX_KINDS}, counted in memory since this instance started and never written to the database.`,
    law: CSP_ROLLOUT_LAW,
  });
}
