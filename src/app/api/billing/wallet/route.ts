import { NextRequest, NextResponse } from "next/server";
import { requireAuth, rateLimit, clientKey } from "@/backend/guard";
import { getWallet, FREE_SIGNUP_ACUS } from "@/backend/wallet";

// Live ACU wallet — GET returns the signed-in org's real balance, plan and
// lifetime credited/debited totals (the numbers the webhook credits and the AI
// routes debit). Demo/zero-config (no accounts) returns a modelled starter
// wallet so the Billing page still renders. Never returns another org's wallet.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const rl = rateLimit(clientKey(req, "wallet-read"), 120, 60_000, Date.now());
  if (!rl.ok) return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });

  const auth = await requireAuth(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  // Demo / no accounts enforced: there is no per-user wallet — return a modelled
  // starter balance and say so, so the UI shows honest "estimate" figures.
  if (!auth.enforced || !auth.uid) {
    return NextResponse.json({
      live: false,
      wallet: { orgId: "demo", balanceAcu: FREE_SIGNUP_ACUS, planId: "free", cycle: null, lifetimeCreditedAcu: FREE_SIGNUP_ACUS, lifetimeDebitedAcu: 0 },
      note: "Demo mode — sign-in with accounts enforced to get a real, metered wallet.",
    });
  }

  const wallet = await getWallet(auth.uid);

  // §230: THE UPGRADE SIGNAL, JOINED TO THE PRODUCT AT LAST.
  //
  // `upgradeRecommendation` has had six signals and one caller since it was
  // written: a POST action on /api/subscription that NO PAGE IN THIS PRODUCT HAS
  // EVER INVOKED. `check:producers` is what found it — four of its inputs are
  // read there and produced nowhere, and the only producer of any of them is a
  // demo fixture. So the most reliable upsell moment in subscription software,
  // the customer who has just hit a plan limit, had never once been detected.
  //
  // It belongs HERE rather than behind an action the client has to think to
  // call, and it takes NOTHING from the client: the plan comes off the wallet we
  // just read and the counts are made server-side, so a customer cannot report
  // themselves inside their limits by sending different numbers.
  const { countableUsage, upgradeRecommendation } = await import("@/backend/subscription");
  let upgrade = null;
  try {
    upgrade = upgradeRecommendation(await countableUsage(auth.uid, wallet.planId || "free"));
  } catch {
    // A counter that cannot be read must not take the wallet down with it: the
    // balance is what this route exists for, and a missing recommendation is a
    // missing recommendation, not a failed billing page.
    upgrade = null;
  }
  return NextResponse.json({ live: true, wallet, upgrade });
}
