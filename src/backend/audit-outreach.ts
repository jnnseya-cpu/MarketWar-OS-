// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// THE AUDIT, TURNED INTO THE MESSAGE — the join that was missing.
//
// WHY THIS EXISTS. Eight months, one outbound message, no customers. The
// diagnosis is distribution, and the asset that should carry it already works:
// a real crawl, 31 measured checks, each finding carrying the sentence that
// says what it COSTS the business, confirmed live on a real site. The platform
// could audit a stranger's website and say something specific and true about
// it — and `grep -rln crawlSite src/backend/` returns the audit route, the deep
// crawler and the blog SEO gate. NOTHING on the acquisition path.
//
// So the message was hand-typed, which is why one was ever sent. The wedge —
// "your site is losing enquiries for these three fixable reasons, here they
// are" — had no mechanism at all. This is the mechanism.
//
// FOUR RULES, and they are what separate this from the cold email everybody
// deletes:
//
//   IT SAYS ONLY WHAT WAS MEASURED. Every sentence comes from a finding with
//   `measured !== false`, and the cost sentence is `AUDIT_COPY`'s own — the
//   text a paying customer reads in their report. Nothing is generated, so
//   there is nothing to hallucinate: no "I noticed you're not ranking", no
//   invented traffic figure, no claim about their revenue.
//
//   IT REFUSES A SITE THAT IS FINE. A business whose site scores well gets no
//   message, because our own instrument says there is nothing to tell them.
//   Emailing them anyway is the pitch that gets reported as spam, and it would
//   also make every other message we send less credible.
//
//   IT NEVER SENDS, AND IT NEVER SAYS IT SENT. This returns a draft. The
//   acquisition ledger's whole value is that "contacted" means a message
//   actually left, on a date — recording an attempt here would corrupt the one
//   number that can diagnose why there are no customers.
//
//   IT CARRIES THE PROOF, NOT THE CLAIM. The link is to the free audit for
//   their own address, so the recipient can check every number themselves
//   without talking to anybody. A cold email whose claims are verifiable in one
//   click is a different object from one that asks to be believed.

import { AUDIT_COPY } from "@/shared/audit-copy";
import { siteOrigin } from "@/shared/site";
import type { CrawlReport, Finding } from "@/backend/crawler";

/** Above this score, we have nothing worth interrupting a stranger about. */
export const QUIET_ABOVE = 85;

/** How many problems one first message may carry. */
export const MAX_POINTS = 3;

export type OutreachDraft = {
  ok: true;
  /** The business's own address, as crawled. */
  url: string;
  score: number;
  grade: CrawlReport["grade"];
  subject: string;
  /** Plain text. The sending stack adds the HTML alternative and the footers. */
  body: string;
  /** Exactly what was quoted, so a reply can be answered without re-running anything. */
  points: { label: string; area: string; detail: string; costs: string }[];
  /** Where they can check it themselves. */
  proofUrl: string;
};

export type OutreachRefusal = {
  ok: false;
  url: string;
  /** Said in full, because every refusal here is a decision not to contact somebody. */
  reason: string;
  score?: number;
};

export type OutreachResult = OutreachDraft | OutreachRefusal;

/**
 * The findings worth putting in a first message.
 *
 * Failures before warnings, heaviest first, and only the ones we MEASURED and
 * that apply to this kind of business. `AUDIT_COPY` must have a cost sentence
 * for the label or it is left out — a finding we cannot explain the cost of has
 * no place in a cold email, however badly it scored.
 */
export function pointsWorthMaking(findings: Finding[], max = MAX_POINTS): Finding[] {
  const usable = findings.filter((f) =>
    f.measured !== false
    && (f as { applicable?: boolean }).applicable !== false
    && (f.severity === "fail" || f.severity === "warn")
    && Boolean(AUDIT_COPY[f.label]?.costs));
  const rank = (s: Finding["severity"]) => (s === "fail" ? 0 : 1);
  return [...usable]
    .sort((a, b) => rank(a.severity) - rank(b.severity) || b.weight - a.weight)
    .slice(0, Math.max(1, max));
}

const host = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } };

/**
 * The draft, or the reason there will not be one.
 *
 * `report` is a real `crawlSite` result. Nothing here crawls: the caller owns
 * the network so this stays pure and can be driven with any report, including
 * the ones that must produce a refusal.
 */
export function outreachFromAudit(
  report: CrawlReport,
  opts: { fromName: string; proofOrigin?: string; max?: number } = { fromName: "" },
): OutreachResult {
  const url = report.finalUrl || report.url;

  // A SITE WE COULD NOT READ IS NOT A PROSPECT. Guessing at why would mean
  // telling a stranger something about their business that we did not measure.
  if (!report.ok) {
    return { ok: false, url, reason: `The site could not be read (${report.error || "no response"}), so there is nothing measured to tell them. Re-crawl before deciding anything about this prospect.` };
  }

  if (report.score > QUIET_ABOVE) {
    return {
      ok: false, url, score: report.score,
      reason: `Scored ${report.score}/100, which is above the ${QUIET_ABOVE} we treat as "nothing to say". Our own audit finds nothing worth interrupting them about, so no message is drafted. Emailing them anyway is the pitch that gets reported as spam.`,
    };
  }

  const points = pointsWorthMaking(report.findings, opts.max);
  if (!points.length) {
    return {
      ok: false, url, score: report.score,
      reason: `Scored ${report.score}/100, but nothing we could MEASURE explains it — the failures are unmeasured checks (a JavaScript-rendered page, usually). A first message has to quote a number the recipient can verify.`,
    };
  }

  const origin = (opts.proofOrigin || siteOrigin() || "https://www.marketwaros.com").replace(/\/$/, "");
  const proofUrl = `${origin}/audit?url=${encodeURIComponent(url)}`;
  const h = host(url);

  // THE SUBJECT NAMES THE WORST ONE. Not a question, not curiosity bait: the
  // thing we found, on their site, by name.
  const worst = points[0];
  const subject = `${h}: ${worst.label.toLowerCase()} — and what it costs you`;

  const lines: string[] = [];
  lines.push(`I ran our free website audit on ${h} this morning. It scored ${report.score} out of 100 (grade ${report.grade}) across ${report.findings.length} checks.`);
  lines.push("");
  lines.push(points.length === 1 ? "The one that costs you most:" : `The ${points.length} that cost you most:`);
  lines.push("");
  for (const p of points) {
    const copy = AUDIT_COPY[p.label];
    lines.push(`${p.label} — ${p.detail}`);
    lines.push(copy.costs);
    lines.push("");
  }
  lines.push(`Every number above is on this page, for your own address, with no account and no card: ${proofUrl}`);
  lines.push("");
  lines.push("If any of it is wrong, tell me and I will show you how it was measured. If it is right and you want the fixes, I can do that too.");
  if (opts.fromName.trim()) {
    lines.push("");
    lines.push(opts.fromName.trim());
  }

  return {
    ok: true, url, score: report.score, grade: report.grade,
    subject, body: lines.join("\n"), proofUrl,
    points: points.map((p) => ({ label: p.label, area: p.area, detail: p.detail, costs: AUDIT_COPY[p.label].costs })),
  };
}

/** The sentence to quote rather than paraphrase. */
export const OUTREACH_LAW =
  "A first message says only what was measured, in the audit's own words, with a link that lets the recipient check every number. "
  + "A site our own instrument scores well gets no message at all, and drafting one is never sending one: "
  + "the acquisition ledger's 'contacted' must mean a message that actually left.";
