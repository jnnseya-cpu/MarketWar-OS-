import { NextRequest, NextResponse } from "next/server";
import { resolveBrandAccess, walletIdForBrand } from "@/backend/brand-access";
import { jsonRoute } from "@/backend/route-guard";
import { canAffordAction, debitAcus, ACTION_COST_ACU } from "@/backend/wallet";
import { rememberedIds, recordSweep, sweepState, REMEMBER_DAYS, MAX_REMEMBERED } from "@/backend/conversation-sweeps";
import { runAgent } from "@/backend/provider";
import { gatewayLangFrom } from "@/backend/gateway";
import {
  findConversations, rankConversations, CONVERSATION_LAW, CONVERSATION_SOURCES, TARGET_PER_DAY,
  type ReplyTarget,
} from "@/backend/conversation-finder";

// FIND THE CONVERSATIONS, DRAFT THE REPLIES, POST NOTHING.
//
// POST { brandId, queries[], competitors?, draft?, target? }
//   → the real public conversations found, the ones carrying buying intent,
//     and a drafted reply for the top few — none of them sent.
// GET → the doctrine, the sources, the law.
//
// WHY THIS ROUTE EXISTS SEPARATELY FROM /api/market-listening. That one is the
// scorer and it is pure: give it mentions, it scores them, it touches no
// network and costs nothing. This one goes OUT — it makes real HTTP calls to
// public sources and real provider calls to draft replies. Those are different
// risk and different money, so they are different doors: this one authenticates,
// resolves the tenant, and meters.

export const runtime = "nodejs";

// Network reads plus a few provider calls. The ceiling is the platform's, not
// the effort law's: work that cannot finish inside it is handed back as "not
// yet drafted" with the reason, never as a failure.
export const maxDuration = 60;

/**
 * Drafts attempted in ONE request. Finding fifteen conversations is cheap;
 * drafting fifteen replies is fifteen provider calls, which no single
 * serverless invocation should try to hold open. The rest come back marked as
 * awaiting a draft, with the count, so nothing is silently dropped.
 */
const MAX_DRAFTS_PER_REQUEST = 5;

type DraftedTarget = ReplyTarget & {
  draft: string | null;
  draftMode: "live" | "demo" | null;
  draftNote: string;
};

async function POSTImpl(req: NextRequest) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const brandId = typeof body.brandId === "string" ? body.brandId.trim() : "";
  const access = await resolveBrandAccess(req, brandId);
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });

  const queries = Array.isArray(body.queries)
    ? (body.queries as unknown[]).filter((q): q is string => typeof q === "string").map((q) => q.trim()).filter(Boolean)
    : [];
  if (queries.length === 0) {
    return NextResponse.json({ error: "queries[] is required — at least one search term." }, { status: 400 });
  }
  const competitors = Array.isArray(body.competitors)
    ? (body.competitors as unknown[]).filter((c): c is string => typeof c === "string")
    : [];
  const wantDrafts = body.draft !== false; // drafting is the point; opt out explicitly
  const target = typeof body.target === "number" ? body.target : TARGET_PER_DAY;

  // NO ACUs, NO AI — and no crawl either. Checked at the door, charged at the
  // call that actually happens, exactly as /api/ai-jobs does it.
  const affordCrawl = await canAffordAction(access, "crawl", 1);
  if (!affordCrawl.ok) return NextResponse.json({ error: affordCrawl.error }, { status: 402 });

  const walletId = await walletIdForBrand(brandId);

  // --- 1. Find. Real sources, real posts, or nothing. ----------------------
  // WHAT THIS BRAND HAS ALREADY BEEN SHOWN IS EXCLUDED BEFORE THE CEILING IS
  // APPLIED, so "15 a day" means fifteen NEW threads rather than fifteen rows
  // of which fourteen were yesterday's. `repeat: true` turns that off for
  // somebody deliberately re-running the same search.
  const repeat = body.repeat === true;
  const exclude = repeat ? new Set<string>() : await rememberedIds(brandId);
  const found = await findConversations({ queries, target, exclude });
  const anySourceRead = found.sources.some((s) => s.ok);
  if (anySourceRead) {
    // A sweep that reached a source is charged whether or not it found
    // anything — bandwidth was spent and an empty week is a real answer. A
    // sweep that reached NOTHING is not charged: there is nothing to pay for.
    await debitAcus(walletId, ACTION_COST_ACU.crawl);
  }

  // --- 2. Rank. The existing scorer, not a second one. ---------------------
  const { targets, note: rankNote } = rankConversations(found.conversations, competitors);

  // --- 3. Draft. Never send. ----------------------------------------------
  const drafted: DraftedTarget[] = [];
  let providerCalls = 0;
  if (wantDrafts && targets.length > 0) {
    const affordDraft = await canAffordAction(access, "llm", 1);
    for (const [i, t] of targets.entries()) {
      if (!affordDraft.ok) {
        drafted.push({ ...t, draft: null, draftMode: null, draftNote: `Not drafted: ${affordDraft.error} This thread is NOT marked as seen, so the next sweep returns it and drafts it once there are ACUs. Nothing was charged for it.` });
        continue;
      }
      if (i >= MAX_DRAFTS_PER_REQUEST) {
        drafted.push({ ...t, draft: null, draftMode: null, draftNote: `Not drafted yet — one request drafts the top ${MAX_DRAFTS_PER_REQUEST}, because each draft is a provider call and no single request should hold five more open. This thread is NOT marked as seen, so searching again returns it and drafts it.` });
        continue;
      }
      const result = await runAgent(
        "conversation-responder",
        {
          brandId,
          business: typeof body.business === "string" ? body.business : brandId,
          thread: t.title,
          url: t.url,
          post: t.text,
          author: t.author,
          need: t.need,
          readiness: t.purchaseReadiness,
          urgency: t.urgency,
          competitorsMentioned: t.competitorsMentioned.join(", "),
        },
        gatewayLangFrom(req),
        { budgetMs: 20_000, perCallMs: 18_000 },
      );
      // ONCE PER PROVIDER CALL THAT ACTUALLY HAPPENED. A demo answer reached no
      // provider; a cached answer was already paid for when it was generated.
      // Charging either would bill the customer for work nobody did.
      if (result.mode === "live" && !result.cached) {
        await debitAcus(walletId, ACTION_COST_ACU.llm);
        providerCalls += 1;
      }
      drafted.push({
        ...t,
        draft: result.output,
        draftMode: result.mode,
        draftNote:
          result.mode === "demo"
            ? "Drafted in demo mode — no AI provider is configured, so this is the agent's deterministic example and not a reply about this thread. Nothing was charged."
            : result.cached
              ? "Reused from an identical earlier draft — no provider was called and nothing was charged."
              : "Drafted by the conversation-responder agent. NOT SENT.",
      });
    }
  }

  // --- 4. Remember — but ONLY what was actually finished. ------------------
  //
  // THE MEMORY MUST NOT SWALLOW UNFINISHED WORK, and the first version of this
  // did. Recording every conversation the sweep returned meant a thread past
  // the per-request draft cap, or one skipped because the ACUs ran out, was
  // marked "already shown" and excluded from every future sweep — found once,
  // never drafted, gone. It also made two messages above into lies: "call again
  // for the rest" and "top up and it drafts without being found again" both
  // depend on the thread coming BACK.
  //
  // So a target whose draft did not happen is deliberately NOT remembered. The
  // unit of done is "there is a reply you could post", not "a row was printed".
  // A SWEEP THAT READ NOTHING IS NOT A SWEEP. Stamping `lastSweepAt` when both
  // sources refused would tell the customer "last swept just now" — so the
  // screen reads as up to date while nothing was ever looked at. That is the
  // same class of defect as a check that passes for a reason unrelated to what
  // it tests, and it is the one a person would act on.
  const undrafted = new Set(drafted.filter((d) => d.draft === null).map((d) => d.mentionId));
  const sweep = anySourceRead
    ? await recordSweep(
        brandId,
        found.conversations.map((c) => c.mention.id).filter((id) => !undrafted.has(id)),
      )
    : await sweepState(brandId);

  return NextResponse.json({
    brandId,
    queries,
    counts: {
      conversationsFound: found.conversations.length,
      alreadySeen: found.alreadySeen,
      withBuyingIntent: targets.length,
      drafted: drafted.filter((d) => d.draft !== null).length,
      /** Found, shown, but with no reply drafted — these come back next time. */
      awaitingDraft: drafted.filter((d) => d.draft === null).length,
      providerCalls,
      ceiling: target,
    },
    sweep,
    sources: found.sources,
    targets: wantDrafts ? drafted : targets,
    notes: { finding: found.note, ranking: rankNote },
    sent: false,
    sendNote: "Nothing here has been posted. Every draft needs a human to approve it, and the community-risk section of each draft says when the honest answer is not to reply at all.",
    law: CONVERSATION_LAW,
  });
}

async function GETImpl() {
  return NextResponse.json({
    engine: "Conversation Finder — real public conversations, drafted replies, nothing sent",
    doctrine:
      "Finds conversations that actually exist on public, keyless sources and hands them to the same buying-intent scorer the posted-mentions path uses. A source that cannot be read contributes nothing and says so; it is never filled in with examples. The daily target is a ceiling on work, never a promise of volume.",
    sources: CONVERSATION_SOURCES,
    targetPerDay: TARGET_PER_DAY,
    draftsPerRequest: MAX_DRAFTS_PER_REQUEST,
    // The memory that makes a repeat sweep return only what is new, and both
    // of its honest bounds — a memory that silently forgets is worse than one
    // that never remembered.
    memory: {
      rememberDays: REMEMBER_DAYS,
      maxRemembered: MAX_REMEMBERED,
      note: `A thread already shown is held back for ${REMEMBER_DAYS} days, after which it can surface again — by then it is a fresh opportunity rather than a repeat. At most ${MAX_REMEMBERED} are remembered per brand; past that the oldest go first. Send repeat:true to search without the memory.`,
    },
    cost: { finding: ACTION_COST_ACU.crawl, perDraft: ACTION_COST_ACU.llm },
    law: CONVERSATION_LAW,
  });
}

// GUARDED, BECAUSE THIS ROUTE CALLS OUT. It reads two public sources over the
// network and then asks a provider: either can hang, and an unguarded throw or
// a platform kill answers with an HTML error page, which reaches the customer as
// `Unexpected token '<'` and names nothing. The guard turns both into JSON that
// says which route, how long it had, and that nothing was charged for work that
// did not finish.
export const POST = jsonRoute(POSTImpl as never, { maxSeconds: 60, label: "/api/conversations" });
export const GET = jsonRoute(GETImpl as never, { maxSeconds: 60, label: "/api/conversations" });
