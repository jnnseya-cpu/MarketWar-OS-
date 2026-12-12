import { NextRequest, NextResponse } from "next/server";
import {
  ownerDashboard, demoOwnerDashboard, recyclingRoi, exportCharges,
  ACU_RULES, COST_CONTROLS, REVENUE_LAYERS, type LedgerEntry,
} from "@/backend/admin-economics";
import { requireAuthEnforced } from "@/backend/guard";
import { adminDb } from "@/backend/firebase-admin";
import { query as auditQuery } from "@/backend/audit-log";
import { platformKpis } from "@/shared/platform-kpis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Read the REAL platform ACU cost-ledger from Firestore. A fresh live account has
// no usage yet, so this returns [] → the dashboard shows honest zeros, never the
// fabricated demo seed. Once AI actions log LedgerEntry rows to `acu_ledger`, the
// owner console fills in automatically.
async function readOwnerLedger(): Promise<LedgerEntry[]> {
  if (!adminDb) return [];
  try {
    const snap = await adminDb.collection("acu_ledger").limit(5000).get();
    return snap.docs.map((d) => d.data() as LedgerEntry);
  } catch {
    return [];
  }
}

// Platform-Owner Economics API (spec §16 + "Administrative Controls").
// OWNER-ONLY surface — this is the single place provider cost and gross margin
// are ever computed for display; user-facing surfaces (/api/acu et al.) never
// expose provider cost. In production this route sits behind the platform-owner
// role gate (U10/U11) and reads the acu_ledger; in demo it uses a deterministic
// ledger so the Owner Dashboard renders with zero config.
//
// POST { action: "dashboard", ledger?: LedgerEntry[] }  → OwnerDashboard
// POST { action: "recycling", generationCostGbp, salePriceAcus, unitsSold }
// GET  → doctrine, ACU rules, cost controls, revenue layers, export charges, demo dashboard

export async function POST(req: NextRequest) {
  try {
    // Owner-only economics (provider cost + gross margin). Enforced in production;
    // open in zero-config demo. Requires the platform_admin scope when live.
    const auth = await requireAuthEnforced(req, { scope: "platform_admin" });
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
    let body: Record<string, unknown> = {};
    try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }); }
    const action = typeof body.action === "string" ? body.action : "dashboard";

    if (action === "dashboard") {
      // LIVE (Firebase configured + authenticated owner): compute from the REAL
      // ledger. No usage yet → honest zeros, never the demo seed.
      if (auth.enforced) {
        const ledger = await readOwnerLedger();
        return NextResponse.json({ ...ownerDashboard(ledger), mode: "live", empty: ledger.length === 0 });
      }
      // DEMO (zero-config, no Firebase): a client-supplied ledger, else the seed.
      const ledger = Array.isArray(body.ledger) ? (body.ledger as LedgerEntry[]) : null;
      const live = Boolean(ledger && ledger.length);
      return NextResponse.json({ ...(live ? ownerDashboard(ledger!) : demoOwnerDashboard()), mode: live ? "live" : "demo" });
    }

    if (action === "recycling") {
      const num = (k: string, d = 0) => (typeof body[k] === "number" ? (body[k] as number) : d);
      return NextResponse.json(recyclingRoi({
        generationCostGbp: num("generationCostGbp", 1),
        salePriceAcus: num("salePriceAcus", 200),
        unitsSold: num("unitsSold", 1),
      }));
    }

    // §98 — MarketWar's own product KPIs, as opposed to its money.
    //
    // Wired to what genuinely exists today, which is the AI generation entries
    // in the audit log. Accounts, regenerations and publish outcomes are NOT
    // instrumented yet, so those come back as "not enough yet" with what each
    // one needs. That is the honest state, and a panel of things we cannot yet
    // see about our own product is more useful than four invented figures.
    if (action === "product-kpis") {
      const generations = auditQuery({ action: "ai.generate", limit: 500 })
        .map((e) => ({ id: e.id, kind: "generated" as const }));
      return NextResponse.json({
        ...platformKpis({ accounts: [], generations, publishes: [] }),
        instrumentation: {
          measured: ["AI generations, from the audit log"],
          missing: [
            "Account signup, first campaign and first lead timestamps — nothing records them yet.",
            "Regenerations as distinct from first generations — the gateway records one action for both.",
            "Publish outcomes — the publication ledger has no listing function.",
          ],
        },
      });
    }

    return NextResponse.json({ error: "Unknown action — use dashboard, recycling or product-kpis" }, { status: 400 });
  } catch {
    // Never 500 the owner console — degrade to the deterministic demo dashboard.
    return NextResponse.json({ ...demoOwnerDashboard(), mode: "demo" });
  }
}

export async function GET(req: NextRequest) {
  const auth = await requireAuthEnforced(req, { scope: "platform_admin" });
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  return NextResponse.json({
    engine: "Platform-Owner Economics Engine — the utility-company back office",
    doctrine: "Monetise usage, not access. Every AI action logs its true provider cost; the OWNER sees gross margin, the user never sees provider cost. Margin wins on a lower cost base (caching, reuse, small-model routing, ACU recycling), never by breaching the floor.",
    ownerOnly: true,
    acuRules: ACU_RULES,
    costControls: COST_CONTROLS,
    revenueLayers: REVENUE_LAYERS,
    exportCharges: exportCharges(),
    demoDashboard: demoOwnerDashboard(),
  });
}
