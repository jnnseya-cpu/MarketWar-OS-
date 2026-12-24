"use client";

// THE CONVERSATIONS SCREEN — where the found threads and their drafted replies
// are actually looked at.
//
// The scoring brain behind this has existed for months and `/api/market-listening`
// has NEVER had a page. That is why this one exists: a capability nothing can
// reach is not a capability, and the finder would have inherited exactly the
// same fate — an endpoint only its author knew about.
//
// Two things this page deliberately does NOT have:
//
//   • No "mark as replied" and no "post it" button. Nothing here is stored and
//     nothing is sent, so a control implying either would be a placeholder
//     wearing the clothes of a feature. You get the thread and the draft; the
//     posting happens where the conversation lives, by a person who read it.
//   • No row the sweep did not return. When a source could not be read the page
//     says which one and why, in the source's own words, instead of showing a
//     tidy list that looks like a full answer.

import { useCallback, useState } from "react";
import { PageHeader, Pill } from "@/components/ui";
import { AlertTriangle, Copy, ExternalLink, Loader2, MessagesSquare, Search } from "lucide-react";
import { useActiveBrand } from "@/frontend/brand-context";
import { authedFetch } from "@/frontend/api-client";

type SourceOutcome = { source: string; ok: boolean; found: number; note: string };
type Target = {
  mentionId: string; author: string; text: string; need: string;
  purchaseReadiness: "high" | "medium" | "low";
  urgency: "high" | "medium" | "low";
  competitorsMentioned: string[];
  recommendedResponse: string; confidence: number;
  url: string; title: string; sourceName: string;
  draft?: string | null; draftMode?: "live" | "demo" | null; draftNote?: string;
};
type Result = {
  counts: { conversationsFound: number; alreadySeen: number; withBuyingIntent: number; drafted: number; awaitingDraft: number; providerCalls: number; ceiling: number };
  sources: SourceOutcome[];
  targets: Target[];
  notes: { finding: string; ranking: string };
  sweep: { lastSweepAt: string | null; remembered: number };
  sent: boolean;
  sendNote: string;
};

const READINESS: Record<string, "good" | "warn" | "info"> = { high: "good", medium: "warn", low: "info" };

/**
 * The quoted post WITHOUT the title the card already shows above it.
 *
 * Falls back to the whole text when the title is not the opening line — a
 * Hacker News comment has a story title that is not part of its own body, so
 * trimming blindly would eat the first sentence of the comment.
 */
function excerptOf(t: Target): string {
  const text = t.text.trim();
  const title = t.title.trim();
  if (!title || !text.startsWith(title)) return text;
  const rest = text.slice(title.length).trim();
  return rest || text;
}

export default function ConversationsPage() {
  const { activeId: brandId, activeBrand } = useActiveBrand();
  const [terms, setTerms] = useState("");
  const [competitors, setCompetitors] = useState("");
  const [draft, setDraft] = useState(true);
  const [repeat, setRepeat] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const run = useCallback(async () => {
    const queries = terms.split(",").map((t) => t.trim()).filter(Boolean);
    if (!brandId || queries.length === 0) return;
    setBusy(true); setError(null);
    try {
      const res = await authedFetch("/api/conversations", {
        method: "POST",
        body: JSON.stringify({
          brandId,
          // The drafter writes in the first person as this business, so it is
          // given the name rather than the opaque brand id.
          business: activeBrand?.name || brandId,
          queries,
          competitors: competitors.split(",").map((c) => c.trim()).filter(Boolean),
          draft,
          repeat,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setError(d.error || "That search did not go through."); return; }
      setResult(d as Result);
    } catch {
      setError("Network error — nothing was searched and nothing was charged.");
    } finally { setBusy(false); }
  }, [brandId, activeBrand, terms, competitors, draft, repeat]);

  const header = (
    <PageHeader
      kicker="Conversations"
      title="Who is asking for this right now"
      subtitle="Real public threads on Reddit and Hacker News where somebody is looking for what you sell — with a reply drafted for each. Nothing is posted: you get the thread and the draft, and you decide."
      actions={result ? (
        <Pill tone={result.counts.withBuyingIntent > 0 ? "good" : "warn"}>
          {result.counts.conversationsFound} found · {result.counts.withBuyingIntent} with intent
        </Pill>
      ) : undefined}
    />
  );

  // THE EMPTY STATE KEEPS THE HEADING — the lesson from the acquisition page,
  // which was the one route in the whole platform that rendered with no <h1>.
  if (!brandId) {
    return (
      <div>
        {header}
        <p className="text-sm text-slate-400">Pick a brand to search conversations for.</p>
      </div>
    );
  }

  return (
    <div>
      {header}

      <div className="card mb-6 p-5">
        <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-400" htmlFor="terms">
          What would somebody type if they wanted you
        </label>
        <input
          id="terms"
          value={terms}
          onChange={(e) => setTerms(e.target.value)}
          placeholder="lead generation tool, cold email alternative, marketing automation"
          className="w-full rounded-lg border border-white/10 bg-ink-900/60 px-3 py-2 text-sm text-white placeholder:text-slate-600"
        />
        <p className="mt-1 text-[11px] text-slate-500">Comma-separated. These are search terms, not keywords to rank for — phrase them the way a frustrated person types.</p>

        <label className="mt-4 mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-400" htmlFor="competitors">
          Competitors to watch for (optional)
        </label>
        <input
          id="competitors"
          value={competitors}
          onChange={(e) => setCompetitors(e.target.value)}
          placeholder="heycatch, jasper"
          className="w-full rounded-lg border border-white/10 bg-ink-900/60 px-3 py-2 text-sm text-white placeholder:text-slate-600"
        />
        <p className="mt-1 text-[11px] text-slate-500">A thread naming one of these scores higher — and the draft acknowledges what that tool is good at rather than knocking it.</p>

        <div className="mt-4 flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} className="h-4 w-4 rounded border-white/20 bg-ink-900" />
            Draft a reply for each (costs one AI action per draft)
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={repeat} onChange={(e) => setRepeat(e.target.checked)} className="h-4 w-4 rounded border-white/20 bg-ink-900" />
            Include ones I have already seen
          </label>
          <button
            onClick={() => void run()}
            disabled={busy || terms.trim() === ""}
            className="btn-primary inline-flex items-center gap-2 disabled:opacity-40"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
            {busy ? "Reading the sources…" : "Find conversations"}
          </button>
        </div>
        {error && <p className="mt-3 text-sm text-rose-300">{error}</p>}
      </div>

      {result && (() => {
        // Computed from the per-source outcomes rather than from the empty
        // count, because "found nothing" and "could not look" produce the same
        // zero and mean opposite things.
        const noSourceRead = result.sources.length > 0 && result.sources.every((s) => !s.ok);
        return (
        <>
          {/* EVERY SOURCE ACCOUNTS FOR ITSELF. "Found nothing" and "could not
              look" are different answers and the customer is owed the difference. */}
          <div className="mb-6 grid gap-3 sm:grid-cols-2">
            {result.sources.map((s) => (
              <div key={s.source} className={`rounded-xl border p-4 ${s.ok ? "border-white/10 bg-ink-900/50" : "border-amber-500/30 bg-amber-500/[0.06]"}`}>
                <div className="flex items-center justify-between">
                  <p className="font-display text-sm font-bold capitalize text-white">{s.source}</p>
                  <Pill tone={s.ok ? "info" : "warn"}>{s.ok ? `${s.found} read` : "not read"}</Pill>
                </div>
                <p className="mt-2 text-[11px] leading-relaxed text-slate-400">{s.note}</p>
              </div>
            ))}
          </div>

          <p className="mb-2 text-xs leading-relaxed text-slate-400">
            {result.notes.finding} {result.sendNote}
          </p>

          {/* THE MEMORY, SAID OUT LOUD. Without this line a short list looks
              like a weak product rather than a worked one, and the customer has
              no way to tell the difference. */}
          <p className="mb-6 text-[11px] leading-relaxed text-slate-500">
            {result.counts.alreadySeen > 0
              ? `${result.counts.alreadySeen} more thread(s) matched and were held back because you have already been shown them. `
              : ""}
            {result.counts.awaitingDraft > 0
              ? `${result.counts.awaitingDraft} of these have no draft yet and are deliberately NOT remembered, so searching again returns them and drafts them. `
              : ""}
            Remembering {result.sweep.remembered} thread(s) for this brand
            {result.sweep.lastSweepAt ? `, last swept ${new Date(result.sweep.lastSweepAt).toLocaleString()}` : ""}.
            {result.counts.alreadySeen > 0 ? " Tick \u201cinclude ones I have already seen\u201d above to search without the memory." : ""}
          </p>

          {result.targets.length === 0 ? (
            <div className="card p-6">
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
                <div>
                  {/* FOUR DIFFERENT EMPTY ANSWERS, AND CONFLATING THEM IS THE
                      DEFECT. "No source could be read" is a fault on our side;
                      "you are up to date" is good news; "nobody is shopping" is
                      a signal about the market; "nothing came back" is a signal
                      about the search terms. One sentence for all four would
                      make a worked list — or an outage — look like a product
                      that simply found nothing, which is the version of this
                      screen a person would act on wrongly.

                      THE FOURTH WAS ADDED LAST AND IS THE WORST OF THEM: with
                      both sources refusing, the card blamed the customer's
                      search terms for a failure that was entirely ours. */}
                  <p className="font-display text-sm font-bold text-white">
                    {noSourceRead
                      ? "We could not read either source just now."
                      : result.counts.alreadySeen > 0 && result.counts.conversationsFound === 0
                        ? "Nothing new — you are up to date on these terms."
                        : result.counts.conversationsFound === 0
                          ? "No conversations came back for those terms."
                          : `${result.counts.conversationsFound} new conversation(s) came back, none of them asking to buy.`}
                  </p>
                  <p className="mt-2 text-xs leading-relaxed text-slate-400">
                    {noSourceRead
                      ? "That is our problem, not your search. Nothing was charged for this sweep and it was not recorded, so nothing has been used up and no thread has been marked as seen — the per-source line above says what each one answered. Reddit rate-limits, and it usually clears within a few minutes."
                      : result.counts.alreadySeen > 0 && result.counts.conversationsFound === 0
                        ? "Every thread that matched is one you have already been shown. That is the list being worked through rather than the market being quiet — come back tomorrow, widen the terms, or tick the box above to see them again."
                        : result.counts.conversationsFound === 0
                          ? "That is a real answer, not an error. Try the words a person in trouble would actually type rather than the category name — \"spent £400 on ads and got nothing\" finds more than \"marketing platform\"."
                          : "People are talking; none of them are shopping. The reply drafter is deliberately not run on a thread with no intent, because a helpful comment nobody asked for is still an advert."}
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {result.targets.map((t) => (
                <div key={t.mentionId} className="card p-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <MessagesSquare className="h-4 w-4 text-slate-400" />
                    <span className="text-[11px] uppercase tracking-wide text-slate-500">{t.sourceName}</span>
                    <Pill tone={READINESS[t.purchaseReadiness] || "info"}>{t.need} · {t.purchaseReadiness}</Pill>
                    <Pill tone="info">est. confidence {t.confidence}</Pill>
                    {t.competitorsMentioned.length > 0 && <Pill tone="warn">names {t.competitorsMentioned.join(", ")}</Pill>}
                  </div>

                  <a href={t.url} target="_blank" rel="noopener noreferrer" className="mt-3 inline-flex items-center gap-1.5 font-display text-sm font-bold text-white hover:underline">
                    {t.title}
                    <ExternalLink className="h-3.5 w-3.5 text-slate-500" />
                  </a>
                  <p className="text-[11px] text-slate-500">by {t.author}</p>

                  {/* THE TITLE IS IN THE TEXT ON PURPOSE AND MUST NOT BE SHOWN
                      TWICE. The finder joins a Reddit title to its body because
                      the buying-intent phrase is as often in the title as in the
                      post — that is deliberate and tested. On screen it made the
                      heading appear again as the first line of the quote, which
                      no assertion would ever have reported. */}
                  <p className="mt-3 whitespace-pre-wrap border-l-2 border-white/10 pl-3 text-xs leading-relaxed text-slate-300">{excerptOf(t)}</p>

                  {t.draft ? (
                    <div className="mt-4">
                      <div className="mb-2 flex items-center justify-between">
                        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                          Drafted reply — not sent
                        </p>
                        <button
                          onClick={() => { void navigator.clipboard.writeText(t.draft || ""); setCopied(t.mentionId); }}
                          className="inline-flex items-center gap-1.5 rounded-md border border-white/10 px-2 py-1 text-[11px] text-slate-300 hover:border-white/25"
                        >
                          <Copy className="h-3 w-3" />
                          {copied === t.mentionId ? "Copied" : "Copy draft"}
                        </button>
                      </div>
                      <pre className="whitespace-pre-wrap rounded-lg border border-white/10 bg-ink-900/60 p-3 font-mono text-[11px] leading-relaxed text-slate-200">{t.draft}</pre>
                      {t.draftNote && <p className="mt-2 text-[11px] text-slate-500">{t.draftNote}</p>}
                    </div>
                  ) : (
                    <p className="mt-4 text-[11px] text-slate-500">{t.draftNote || "No reply drafted for this one."}</p>
                  )}

                  <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
                    Scorer&rsquo;s angle: {t.recommendedResponse}
                  </p>
                </div>
              ))}
            </div>
          )}
        </>
        );
      })()}
    </div>
  );
}
