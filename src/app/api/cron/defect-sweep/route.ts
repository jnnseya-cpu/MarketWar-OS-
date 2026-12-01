import { NextRequest, NextResponse } from "next/server";
import { cronAuthorised, requireAuthEnforced } from "@/backend/guard";
import { listDefects, sweepDefects, budgetState } from "@/backend/defect-register";
import { catalogueViolations, DEFECT_DOCTRINE } from "@/shared/defect-triage";

// THE AUTOMATED PASS — the only caller of the defect sweep.
//
// POST  (scheduler only) → run one pass
// GET   (platform_admin) → the register, the escalations, and the budget
//
// SCHEDULER-ONLY, AND IT FAILS CLOSED. `cronAuthorised` refuses when
// CRON_SECRET is unset rather than treating an unconfigured deployment as an
// open one — which matters more here than on any other scheduled path, because
// this is the route that RUNS REMEDIES. An anonymous caller who could reach it
// would hold the pipeline's whole authority, and a flood of calls to it would
// be a way to spend the daily remedy budget in a minute.
//
// THE CATALOGUE IS CHECKED BEFORE ANYTHING RUNS. `catalogueViolations()` is the
// self-check from the policy file: no forbidden verb, every automated remedy
// idempotent, no remedy allowed more attempts than the loop rule permits. If it
// ever returns a finding, this route REFUSES THE WHOLE PASS rather than running
// the good remedies and ignoring the bad one. A build-time test asserts the
// same thing, so this is the second of two locks on the same door — deliberate,
// because the thing behind it is "a machine changing a production system with
// nobody watching".
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A pass is bounded in code (CAPS.perSweep, a time budget, the daily remedy
// budget). This is the outer wall: the invocation ceiling, so a sweep cannot
// become the long-running function that eats an invocation and reports nothing
// — the §185 lesson, applied before it could happen again.
export const maxDuration = 60;

const SWEEP_BUDGET_MS = 40_000;

export async function POST(req: NextRequest) {
  const auth = cronAuthorised(req);
  if (!auth.ok) return NextResponse.json({ error: "Unauthorized", reason: auth.reason }, { status: 401 });

  const violations = catalogueViolations();
  if (violations.length > 0) {
    return NextResponse.json(
      {
        error: "The remedy catalogue violates its own rules, so no pass will run.",
        violations,
        doctrine: DEFECT_DOCTRINE,
      },
      { status: 500 },
    );
  }

  const report = await sweepDefects({ budgetMs: SWEEP_BUDGET_MS });
  return NextResponse.json({ ok: true, doctrine: DEFECT_DOCTRINE, ...report });
}

export async function GET(req: NextRequest) {
  // `requireAuthEnforced`, NOT `requireAuth`, and the difference is the one
  // this codebase has already paid for twice. `requireAuth` passes everybody
  // through when Firebase Admin is unconfigured — correct for zero-config demo
  // mode, and on a PRODUCTION deployment whose credential is missing or failed
  // to load it means a stranger is indistinguishable from an admin. What this
  // surface returns is every defect the platform has found in itself: internal
  // routes, stack shapes, the text of our own failures. That is a map of where
  // to push, so it fails closed in production rather than answering an
  // unidentified request.
  const auth = await requireAuthEnforced(req, { scope: "platform_admin" });
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const defects = await listDefects(100);
  return NextResponse.json({
    doctrine: DEFECT_DOCTRINE,
    budget: budgetState(new Date().toISOString()),
    catalogueViolations: catalogueViolations(),
    counts: {
      open: defects.filter((d) => d.state === "open").length,
      remedied: defects.filter((d) => d.state === "remedied").length,
      verified: defects.filter((d) => d.state === "verified").length,
      escalated: defects.filter((d) => d.state === "escalated").length,
    },
    // Escalations first: they are the ones a person has to read, and a list
    // ordered by recency buries them under the ones the machine handled.
    defects: [...defects].sort((a, b) => Number(b.state === "escalated") - Number(a.state === "escalated") || b.count - a.count),
  });
}
