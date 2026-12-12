"use client";

// PASTE YOUR WEBSITE → WHAT AN ATTACKER WOULD FIND.
//
// Built to the same shape as `FreeAudit`, and for the same reason: the order
// matters more than anything else on the page. One box, one button, then three
// true things about their own site that nobody has told them before — and only
// then an ask. Every version that asks first converts a fraction of the version
// that gives first, because the thing being asked for is trust.
//
// WHAT IS DIFFERENT FROM THE AUDIT, and it is the whole product:
//
//   • Each finding says what somebody DOES with it, not that it is "a risk".
//   • The fix is the one for THEIR stack — WordPress, Next.js, Shopify — and
//     when the platform will not let them set headers at all, it says so
//     rather than giving an instruction that cannot be carried out.
//   • There is a prompt to paste into whatever built the site. Most small sites
//     are now partly written by an AI builder, and the shortest route from
//     "finding" to "fixed" is a line the owner can hand straight to it.
//
// THE DEEP TIER IS OFF UNTIL THEY SAY IT IS THEIRS. The checkbox is not a
// formality: those checks request paths the site never published, so the answer
// to "may we?" has to come from a person, unticked by default.

import { useState } from "react";
import { Copy, Loader2, Lock, ShieldAlert, ShieldCheck } from "lucide-react";
import { track } from "@/frontend/analytics";
import { authedFetch } from "@/frontend/api-client";

type Finding = {
  label: string; area: string; severity: string; detail: string; measured: boolean;
  attack?: string; costs?: string; fix?: string; forPlatform?: string; atEdge?: string;
  prompt?: string; notYours?: boolean;
};
type Scan = {
  ok: boolean; url?: string; finalUrl?: string; error?: string;
  platform: { platform: string; label: string; evidence: string; certain: boolean; edge: string; server: string; version: string; versionFrom: string; canSetHeaders: boolean };
  score: number; grade: string;
  findings: Finding[];
  counts: { checked: number; measured: number; failed: number; warned: number; passed: number; unknown: number };
  agentPrompt: string; doctrine: string;
};
type Answer = {
  scan?: Scan; error?: string;
  deep?: { ran: boolean; offer?: string; refusal?: string; requested?: string[]; note?: string; stoppedEarly?: boolean };
  agentPrompt?: string; headline?: string;
};

// The crawler's own vocabulary, so a colour never has to be inferred from a
// word the engine does not emit — the defect the audit's severity colours had
// for months, where every finding fell through to grey.
const tone = (s: string) =>
  s === "critical" ? "border-rose-500/30 bg-rose-500/[0.06] text-rose-100"
    : s === "high" ? "border-rose-500/25 bg-rose-500/[0.05] text-rose-100"
      : s === "medium" ? "border-amber-500/30 bg-amber-500/[0.06] text-amber-100"
        : s === "low" ? "border-amber-500/25 bg-amber-500/[0.05] text-amber-100"
          : s === "unknown" ? "border-white/10 bg-ink-900/60 text-slate-300"
            : "border-emerald-500/25 bg-emerald-500/[0.05] text-emerald-100";

export default function SecurityScan({ initialUrl = "" }: { initialUrl?: string } = {}) {
  const [url, setUrl] = useState(initialUrl);
  // UNTICKED, AND IT STAYS UNTICKED. A pre-ticked "I own this" would make the
  // one declaration that authorises the deep checks worth nothing.
  const [owns, setOwns] = useState(false);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showPasses, setShowPasses] = useState(false);

  async function run() {
    setBusy(true); setError(null); setCopied(false);
    try {
      // AUTHED, AND NOT ONLY BECAUSE THE LANE AUDIT SAYS SO. The deep tier
      // requires a signed-in account, so a bare `fetch` carries no bearer and
      // the ownership checkbox could never have worked for a signed-in user —
      // a functional bug the gate caught before anybody pressed it. For a
      // signed-out visitor this behaves exactly like `fetch`, which is what
      // the free tier needs.
      const res = await authedFetch("/api/security-scan", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(owns ? { url, authorisation: "own", deep: true } : { url }),
      });
      // Read as text first, then parse — the audit learned this the hard way:
      // when something OTHER than the route answers (a 502, an HTML error page,
      // a function killed at its limit) `res.json()` throws and the reason is
      // discarded in exactly the case where the reason matters most.
      const raw = await res.text();
      let d: Answer = {};
      try { d = raw ? (JSON.parse(raw) as Answer) : {}; } catch { d = {}; }

      if (!res.ok && !d.scan) {
        setError(d.error || (res.status === 429
          ? "That is a lot of scans in a minute. Wait a moment and try again."
          : `The scan did not finish (HTTP ${res.status}).`));
        return;
      }
      setAnswer(d);
      track("security_scan_run", { deep: owns, score: d.scan?.score ?? -1 });
    } catch (e) {
      setError(e instanceof Error ? e.message : "The scan could not run.");
    } finally { setBusy(false); }
  }

  const scan = answer?.scan;
  const prompt = answer?.agentPrompt || scan?.agentPrompt || "";
  const problems = (scan?.findings || []).filter((f) => f.severity !== "ok" && f.severity !== "unknown");
  const unknowns = (scan?.findings || []).filter((f) => f.severity === "unknown");
  const passes = (scan?.findings || []).filter((f) => f.severity === "ok");

  return (
    <div className="not-prose">
      <form onSubmit={(e) => { e.preventDefault(); void run(); }} className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.05] p-5">
        <label className="block text-sm font-semibold text-white" htmlFor="scan-url">Your website</label>
        <p className="mt-1 text-xs leading-relaxed text-slate-400">
          We read what your site already serves every visitor, and public DNS. Nothing is exploited, no form is
          submitted and no password is tried.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <input
            id="scan-url" value={url} onChange={(e) => setUrl(e.target.value)}
            placeholder="yourbusiness.co.uk" autoComplete="url" inputMode="url"
            className="min-w-[220px] flex-1 rounded-lg border border-white/10 bg-ink-950/70 px-3 py-2.5 text-sm text-white outline-none focus:border-emerald-500/50"
          />
          <button type="submit" disabled={busy || !url.trim()} className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-5 py-2.5 text-sm font-bold text-ink-950 hover:bg-emerald-400 disabled:opacity-60">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldAlert className="h-4 w-4" />}
            {busy ? "Reading your site…" : "Scan my site"}
          </button>
        </div>

        <label className="mt-3 flex items-start gap-2 text-xs leading-relaxed text-slate-300">
          <input type="checkbox" checked={owns} onChange={(e) => setOwns(e.target.checked)} className="mt-0.5 h-3.5 w-3.5 rounded border-white/20 bg-ink-950" />
          <span>
            <strong className="text-white">I own or manage this website.</strong> Then we also ask for the paths an
            attacker tries first — an exposed <code className="text-slate-200">.git</code>,{" "}
            <code className="text-slate-200">.env</code>, a database backup in the webroot, directory listing. Those
            only run on a site somebody has confirmed is theirs, and they need you signed in.
          </span>
        </label>

        {error && <p className="mt-3 rounded-lg border border-rose-500/25 bg-rose-500/[0.06] p-2.5 text-xs text-rose-200">{error}</p>}
      </form>

      {scan && scan.ok && (
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center gap-4 rounded-xl border border-white/10 bg-ink-900/60 p-5">
            <div className="text-center">
              <p className="font-display text-4xl font-bold text-white">{scan.score}<span className="text-lg text-slate-500">/100</span></p>
              <p className="text-xs font-bold text-emerald-300">Grade {scan.grade}</p>
            </div>
            <div className="min-w-[200px] flex-1">
              <p className="text-sm font-semibold text-white">{scan.finalUrl || scan.url}</p>
              <p className="mt-0.5 text-xs text-slate-400">
                Built with <strong className="text-slate-200">{scan.platform.label}</strong>
                {scan.platform.version ? ` ${scan.platform.version}` : ""}
                {scan.platform.edge !== "none" ? `, behind ${scan.platform.edge}` : ""}
                {scan.platform.certain ? "" : " (best match)"} — {scan.platform.evidence}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                {scan.counts.measured} of {scan.counts.checked} checks measured · {problems.length} to fix ·{" "}
                {scan.counts.passed} already right
                {scan.counts.unknown ? ` · ${scan.counts.unknown} could not be checked` : ""}
              </p>
            </div>
          </div>

          {answer?.headline && (
            <p className="rounded-xl border border-rose-500/25 bg-rose-500/[0.06] p-4 text-sm font-semibold text-rose-100">{answer.headline}</p>
          )}

          {/* The offer, when they have not said the site is theirs. Stated as
              what it checks rather than as a teaser. */}
          {answer?.deep && !answer.deep.ran && (answer.deep.offer || answer.deep.refusal) && (
            <p className="rounded-xl border border-white/10 bg-ink-900/40 p-4 text-xs leading-relaxed text-slate-300">
              <Lock className="mr-1.5 inline h-3.5 w-3.5 text-slate-400" />
              {answer.deep.refusal || answer.deep.offer}
            </p>
          )}

          {problems.map((f) => (
            <div key={f.label} className={`rounded-xl border p-4 ${tone(f.severity)}`}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm font-bold">{f.label}</p>
                <span className="text-[11px] font-semibold uppercase tracking-wider opacity-80">{f.severity} · {f.area}</span>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed opacity-90">{f.detail}</p>
              {f.attack && (
                <p className="mt-2.5 text-xs leading-relaxed">
                  <strong className="opacity-90">What somebody does with it: </strong>{f.attack}
                </p>
              )}
              {f.costs && (
                <p className="mt-1.5 text-xs leading-relaxed">
                  <strong className="opacity-90">What it costs you: </strong>{f.costs}
                </p>
              )}
              {f.notYours ? (
                <p className="mt-2.5 rounded-lg border border-white/10 bg-ink-950/40 p-2.5 text-xs leading-relaxed text-slate-300">
                  <strong className="text-white">On {scan.platform.label} this is not yours to set. </strong>{f.forPlatform}
                </p>
              ) : (
                <>
                  {f.forPlatform && (
                    <p className="mt-2.5 rounded-lg border border-white/10 bg-ink-950/40 p-2.5 text-xs leading-relaxed text-slate-200">
                      <strong className="text-white">On {scan.platform.label}: </strong>{f.forPlatform}
                    </p>
                  )}
                  {f.atEdge && (
                    <p className="mt-1.5 rounded-lg border border-white/10 bg-ink-950/40 p-2.5 text-xs leading-relaxed text-slate-200">
                      <strong className="text-white">Or at {scan.platform.edge}, with no deploy: </strong>{f.atEdge}
                    </p>
                  )}
                  {f.fix && !f.forPlatform && (
                    <p className="mt-2.5 text-xs leading-relaxed"><strong className="opacity-90">The fix: </strong>{f.fix}</p>
                  )}
                </>
              )}
            </div>
          ))}

          {/* THE OWNER'S OWN ASK: the prompt for whatever built the site. */}
          {prompt && (
            <div className="rounded-xl border border-white/10 bg-ink-900/40 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">If an AI built your site, paste this into it</p>
                <button
                  type="button"
                  onClick={() => { void navigator.clipboard?.writeText(prompt).then(() => setCopied(true)).catch(() => setCopied(false)); }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-ink-950 hover:bg-emerald-400"
                >
                  <Copy className="h-3.5 w-3.5" /> {copied ? "Copied" : "Copy"}
                </button>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-slate-400">
                Works with Claude Code, Cursor, Lovable, v0 or Replit. It names your stack, lists only what we found,
                and tells the model not to touch anything else.
              </p>
              <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap rounded-lg border border-white/10 bg-ink-950/70 p-3 text-[11px] leading-relaxed text-slate-200">{prompt}</pre>
            </div>
          )}

          {unknowns.length > 0 && (
            <div className="rounded-xl border border-white/10 bg-ink-900/40 p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">Could not be checked</p>
              <p className="mt-1 text-xs leading-relaxed text-slate-400">
                Not a pass and not a failure. These are excluded from the score rather than guessed at.
              </p>
              <ul className="mt-2 space-y-1">
                {unknowns.map((f) => (
                  <li key={f.label} className="text-xs text-slate-300"><strong className="text-slate-200">{f.label}</strong> — {f.detail}</li>
                ))}
              </ul>
            </div>
          )}

          {passes.length > 0 && (
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.05] p-4">
              <button type="button" onClick={() => setShowPasses(!showPasses)} className="flex w-full items-center gap-2 text-left text-xs font-semibold uppercase tracking-wider text-emerald-200">
                <ShieldCheck className="h-4 w-4" /> {passes.length} things you already have right {showPasses ? "—" : "+"}
              </button>
              {showPasses && (
                <ul className="mt-2 space-y-1">
                  {passes.map((f) => (
                    <li key={f.label} className="text-xs text-emerald-100/90"><strong>{f.label}</strong> — {f.detail}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {answer?.deep?.ran && answer.deep.requested && (
            <p className="text-xs leading-relaxed text-slate-500">
              {answer.deep.note} Paths requested: {answer.deep.requested.join(", ")}
            </p>
          )}
          <p className="text-xs leading-relaxed text-slate-500">{scan.doctrine}</p>
        </div>
      )}

      {scan && !scan.ok && (
        <p className="mt-4 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-4 text-sm text-amber-100">{scan.error}</p>
      )}
    </div>
  );
}
