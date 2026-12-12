import { NextRequest, NextResponse } from "next/server";
import {
  addProspect, recordAttempt, setStage, listProspects, funnelFrom, diagnose, rates,
  STAGES, ACQUISITION_DOCTRINE, type Channel, type Stage,
} from "@/backend/acquisition";
import { outreachFromAudit, OUTREACH_LAW, QUIET_ABOVE, MAX_POINTS } from "@/backend/audit-outreach";
import { crawlSite } from "@/backend/crawler";
import { GTM_TARGETS, GTM_DOCTRINE, targetById } from "@/shared/gtm-targets";
import { ENGINE_REGISTRY } from "@/shared/engine-registry";
import { resolveBrandAccess } from "@/backend/brand-access";
import { rateLimit, clientKey } from "@/backend/guard";

// THE ACQUISITION RUN — how many people were actually asked, and what happened.
//
// GET  ?brandId=…&targetId=…   → the pipeline, the counted funnel, the diagnosis
// POST { action: "prospect" }  → add a named business or person
// POST { action: "attempt" }   → record a message that was actually sent
// POST { action: "stage" }     → move one, with the evidence that justifies it
// POST { action: "draft" }     → crawl a prospect's site and DRAFT the first
//                                message from what was measured. Adds them as
//                                `identified`. Sends nothing, records no attempt.
//
// NOT METERED, and it never will be. This is arithmetic over records the
// customer typed; charging for it would be charging somebody to count their own
// sales calls. No provider is called anywhere in this route.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A BUDGET, BECAUSE THIS ROUTE NOW CRAWLS. `action: "draft"` fetches a
// stranger's website through the audit's own crawler, and heavy work with no
// ceiling is killed at the platform's ~10s default — which answers HTML, not
// JSON, and is the same invisible limit that cost this platform 35 consecutive
// Stripe deliveries (§185). The repo's own gate caught the omission the moment
// the import landed.
export const maxDuration = 30;

const CHANNELS: Channel[] = ["email", "linkedin", "whatsapp", "phone", "in_person", "group_post", "referral", "inbound"];

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const brandId = (url.searchParams.get("brandId") || "").trim();
  const targetId = (url.searchParams.get("targetId") || "").trim();

  if (!brandId) {
    return NextResponse.json({ targets: GTM_TARGETS, stages: STAGES, channels: CHANNELS, doctrine: GTM_DOCTRINE });
  }
  const access = await resolveBrandAccess(req, brandId);
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });

  const prospects = await listProspects(brandId, targetId || undefined);
  const funnel = funnelFrom(prospects);
  return NextResponse.json({
    target: targetId ? targetById(targetId) : null,
    targets: GTM_TARGETS,
    stages: STAGES,
    channels: CHANNELS,
    prospects,
    funnel,
    rates: rates(funnel),
    // The engine count is passed in rather than typed, so the sentence "N
    // engines and 0 messages sent" can never quote a number that is out of date.
    diagnosis: diagnose(funnel, ENGINE_REGISTRY.length),
    doctrine: ACQUISITION_DOCTRINE,
  });
}

export async function POST(req: NextRequest) {
  const rl = rateLimit(clientKey(req, "acquisition"), 120, 60_000, Date.now());
  if (!rl.ok) return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }); }
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  const num = (k: string) => (typeof body[k] === "number" ? (body[k] as number) : Number(body[k]) || 0);

  const brandId = str("brandId");
  if (!brandId) return NextResponse.json({ error: "brandId is required" }, { status: 400 });
  const access = await resolveBrandAccess(req, brandId);
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });

  const nowISO = new Date().toISOString();
  const action = str("action") || "prospect";

  if (action === "prospect") {
    const res = await addProspect({
      brandId, targetId: str("targetId") || "marketwar",
      name: str("name"), contact: str("contact"), where: str("where"),
      source: str("source"), nowISO,
    });
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: 400 });
    return NextResponse.json({ prospect: res.prospect, charged: false });
  }

  if (action === "attempt") {
    const channel = (CHANNELS.includes(str("channel") as Channel) ? str("channel") : "email") as Channel;
    const res = await recordAttempt({
      id: str("id"), channel, message: str("message"),
      by: access.uid || "owner", nowISO,
    });
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: 400 });
    return NextResponse.json({ prospect: res.prospect, charged: false });
  }

  if (action === "stage") {
    const res = await setStage({
      id: str("id"), stage: str("stage") as Stage,
      reply: str("reply") || undefined,
      valueGbp: num("valueGbp") || undefined,
      lostReason: str("lostReason") || undefined,
      nowISO,
    });
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: 400 });
    return NextResponse.json({ prospect: res.prospect, charged: false });
  }

  // THE WEDGE, WITH A MECHANISM AT LAST.
  //
  // The free audit works and is confirmed live; the acquisition ledger counts
  // who was asked. Nothing joined them, so the first message was hand-typed —
  // which is why one has ever been sent in eight months. This crawls the
  // prospect's own site and composes the message from the findings and the
  // audit's own cost sentences, or REFUSES and says why.
  //
  // IT DOES NOT SEND, AND IT DOES NOT RECORD AN ATTEMPT. The prospect lands at
  // `identified` — a name we could contact. "Contacted" in this ledger means a
  // message that actually left, on a date, and that is the only reason the
  // funnel can diagnose anything.
  if (action === "draft") {
    const target = str("url");
    if (!target) return NextResponse.json({ error: "A `url` is required — the prospect's own website." }, { status: 400 });

    // The public audit's own crawler, so the private-address guard, the
    // per-hop redirect checks and the robots handling are the same ones the
    // free audit uses. A drafting tool that could be pointed at an internal
    // address would be a nicer-looking version of the SSRF that was closed in
    // §194.
    // A CRAWL IS A SOCKET TO SOMEBODY ELSE'S SERVER, so it gets its own
    // try/catch rather than being allowed to 500 the route. The crawler already
    // returns `ok: false` with a reason for every failure it predicts; this is
    // for the ones it does not.
    let report;
    try {
      report = await crawlSite(target);
    } catch (e) {
      return NextResponse.json({
        error: `The site could not be read: ${e instanceof Error ? e.message : "unknown error"}. Nothing was drafted and no prospect was added.`,
        sent: false,
      }, { status: 502 });
    }
    const draft = outreachFromAudit(report, { fromName: str("fromName"), max: num("max") || MAX_POINTS });

    // Named either way: a business we decided NOT to contact is a decision
    // worth keeping, or the same list gets re-crawled next week.
    const prospect = await addProspect({
      brandId, targetId: str("targetId") || "marketwar",
      name: str("name") || report.finalUrl || target,
      contact: str("contact"), where: str("where") || target,
      source: str("source") || "audit", nowISO,
    });

    return NextResponse.json({
      draft,
      prospect: prospect.ok ? prospect.prospect : null,
      prospectError: prospect.ok ? undefined : prospect.error,
      audit: { ok: report.ok, score: report.score, grade: report.grade, checks: report.findings.length, error: report.error },
      // Said on every response, because the next thing a person does with a
      // draft is decide whether the platform already sent it.
      sent: false,
      note: draft.ok
        ? "Drafted, not sent. Read it, change what you like, send it yourself, then record it with action: \"attempt\" so the funnel counts it."
        : "No message drafted. The reason is in `draft.reason`.",
      law: OUTREACH_LAW,
      quietAbove: QUIET_ABOVE,
      charged: false,
    });
  }

  return NextResponse.json({ error: "Unknown action — use prospect, attempt, stage or draft." }, { status: 400 });
}
