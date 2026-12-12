import { NextRequest, NextResponse } from "next/server";
import { verifyToken, recordEvent, clickTargetSigned } from "@/backend/email-events";
import { classifyAgent } from "@/backend/email-bot-filter";

// Click tracking — records a CLICK for the signed recipient, then 302-redirects
// to the original URL.
//
// IT REDIRECTS ONLY WHERE WE PUT THE LINK. This route used to redirect to
// whatever `?u=` said, after checking nothing but the scheme, and it did so
// EVEN WHEN THE TOKEN WAS ABSENT OR FORGED — the comment here said "forged
// tokens still redirect (so the link works)". That is an open redirect on the
// platform's own authenticated sending domain: anyone could hand out
// `https://<our domain>/api/track/click?u=https://evil.example/login`, and the
// click would arrive at a phishing page having passed through the domain whose
// reputation the entire sending stack exists to protect. Mail filters treat a
// redirector like that as a phishing indicator, so the hole also damages
// deliverability for every customer.
//
// Now the destination is signed into the link alongside the recipient token
// (`email-events.signClickTarget`). Three things must hold, and each closes a
// different attack:
//
//   1. `u` is an http(s) address        — no javascript:/data: targets.
//   2. `t` verifies                     — the click belongs to a real recipient.
//   3. `s` covers (t, u)                — the destination is one WE wrote into
//                                         that recipient's message, so a
//                                         signature cannot be lifted from one
//                                         link onto another URL.
//
// Anything else is refused outright rather than redirected: a link we cannot
// prove we sent is not a link we forward a person along.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const t = req.nextUrl.searchParams.get("t") || "";
  const u = req.nextUrl.searchParams.get("u") || "";
  const s = req.nextUrl.searchParams.get("s") || "";

  let target: string | null = null;
  try {
    const parsed = new URL(u);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") target = parsed.toString();
  } catch { /* invalid URL */ }
  if (!target) return NextResponse.json({ error: "Invalid link" }, { status: 400 });

  const claim = verifyToken(t);

  // SIGNED OVER THE PARAMETER AS IT ARRIVED, not over the normalised form:
  // `new URL(u).toString()` adds a trailing slash and lower-cases the host, so
  // comparing against `target` would reject the very links we minted.
  if (!claim || !clickTargetSigned(t, u, s)) {
    return NextResponse.json(
      { error: "This link could not be verified, so it was not followed." },
      { status: 400 },
    );
  }

  try {
    // Flagged, not dropped. A scanner fetch is real evidence the message was
    // delivered and inspected; it is simply not a person, so it must not be
    // counted as one. Keeping the row means the decision stays reviewable.
    const verdict = classifyAgent(req.headers.get("user-agent"), req.headers, { method: req.method });
    await recordEvent({ brandId: claim.brandId, email: claim.email, type: "click", at: new Date().toISOString(), campaign: claim.campaign || undefined, url: target, meta: { machine: String(verdict.machine), agentReason: verdict.reason } });
  } catch { /* never block the redirect */ }

  return NextResponse.redirect(target, 302);
}
