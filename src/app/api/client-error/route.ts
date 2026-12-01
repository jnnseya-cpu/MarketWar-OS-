import { NextRequest, NextResponse } from "next/server";
import { rateLimit, clientKey, requireAuth } from "@/backend/guard";
import { recordClientError, recentClientErrors } from "@/backend/client-errors";
import { redactSecrets } from "@/shared/secret-shapes";

// Where a crash in the browser goes.
//
// The global error boundary caught the error, printed "Something broke — the OS
// caught it", and reported it to nobody. Not a log, not an endpoint, nothing —
// so the one person who could fix it never learned what broke, and the customer
// was left with a Try again button and no way to say what happened. A boundary
// that swallows the error is a nicer white screen, not a fix.
//
// POST { message, route, digest?, stack? }  → record it
// GET                                        → the recent ones (platform_admin)
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

export async function POST(req: NextRequest) {
  // Open to signed-out users on purpose: a crash on the sign-up page is exactly
  // the one worth hearing about, and that visitor has no session. Rate-limited
  // per client so it cannot be used to flood the log.
  const rl = rateLimit(clientKey(req, "client-error"), 20, 60_000, Date.now());
  if (!rl.ok) return NextResponse.json({ ok: true, recorded: false, note: "rate limited" });

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }
  const str = (k: string, max: number) => (typeof body[k] === "string" ? (body[k] as string).slice(0, max) : "");

  // REDACTED, NOT REFUSED, and the direction is deliberate. A browser error
  // message or stack can carry a token out of a URL or a request body, and this
  // is a STORE — whatever arrives outlives the request. But losing the crash
  // report is the worse failure here: the one on the sign-up page is exactly the
  // one worth hearing about. So the credential is removed and the report is kept.
  // (Refusing is right at the AI gateway, where the alternative is transmitting
  // the key to a third party. Different stakes, different answer.)
  const message = redactSecrets(str("message", 500));
  if (!message) return NextResponse.json({ error: "message required" }, { status: 400 });

  // AND INTO THE DEFECT REGISTER (§189), which is what the automated sweep
  // reads. `recordClientError` is unchanged and still the operator's crash
  // list: this is an addition beside it, not a replacement, because the two
  // answer different questions — "what broke" and "what is being done about
  // it". The signal passed below is STRUCTURAL ONLY: the observer that raised
  // it and the route it happened on. The message travels as data, to be stored
  // and counted, and reaches no decision anywhere in the pipeline.
  // A SWALLOWED FAILURE HERE WOULD BE INVISIBLE, which is why this reports.
  // The first version was `catch {}` with a kind comment, and that is how a
  // capture path that records nothing at all looks exactly like one that works:
  // the caller gets 200, the crash list fills up, and the defect register stays
  // empty forever. The crash list below still must not be lost to a failure
  // here — so the error is caught, and then it is SAID.
  let defect: { ref: string; cls: string } | { error: string };
  try {
    const { recordDefect } = await import("@/backend/defect-register");
    const d = await recordDefect({
      signal: { observer: "error_boundary", route: redactSecrets(str("route", 200)) },
      message,
      stack: redactSecrets(str("stack", 4000)),
      at: new Date().toISOString(),
    });
    defect = { ref: d.ref, cls: d.cls };
  } catch (e) {
    defect = { error: String(e instanceof Error ? e.message : e).slice(0, 200) };
  }

  const ref = await recordClientError({
    message,
    route: redactSecrets(str("route", 200)),
    digest: str("digest", 64),
    // Capped hard: a stack is for us, and an unbounded field from the browser
    // is somewhere to put things that are not stacks.
    stack: redactSecrets(str("stack", 4000)),
    userAgent: (req.headers.get("user-agent") || "").slice(0, 200),
    at: new Date().toISOString(),
  });
  // The defect reference is returned too. Both are OURS — a fingerprint and a
  // class this platform computed — so neither echoes a word the reporter wrote.
  return NextResponse.json({ ok: true, ref, defect });
}

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req, { scope: "platform_admin" });
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  return NextResponse.json({ errors: await recentClientErrors() });
}
