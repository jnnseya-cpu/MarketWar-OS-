// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// WHAT A STRICT POLICY WOULD HAVE BLOCKED, counted before anything is blocked.
//
// Our own scanner reports `Content-Security-Policy` as CRITICAL on
// marketwaros.com, correctly: the enforced policy allows `'unsafe-inline'` in
// `script-src`, which gives away most of what the header is for. The fix our
// own report prints is a per-request nonce — and that is not a free change:
//
//   A nonce has to appear INSIDE the HTML, on every script tag. In the Next.js
//   App Router it is read with `headers()`, and a layout that calls `headers()`
//   is dynamically rendered. This site statically renders 95 pages, and the two
//   JSON-LD components that would need the nonce sit in the ROOT layout — so
//   every one of those pages becomes dynamic. That is a real cost paid in
//   latency, hosting and cacheability, traded for a real security gain, and it
//   is the owner's decision rather than one to make quietly inside a commit.
//
// So the strict policy ships FIRST as `Content-Security-Policy-Report-Only`,
// which blocks nothing and reports everything, exactly as the remedy in
// `security-copy.ts` tells our own customers to do it. This module is where
// those reports are counted, so the decision is made on measurements instead of
// on an argument.
//
// IN MEMORY, BOUNDED, AND NOT PERSISTED. Three reasons, in order:
//
//   • The endpoint that feeds this is necessarily PUBLIC — browsers post
//     violation reports with no credential and no session. An open route that
//     writes to the database is exactly what `check:exposure` exists to keep at
//     zero, and one diagnostic is not worth being the first exception.
//   • Reports arrive per page view. Persisting them would be a write
//     amplification with no reader.
//   • The question is "WHICH directives would break", not "how many times" —
//     and that is answered by a few hundred deduplicated rows.
//
// It therefore survives only until the serverless instance is recycled, which
// is stated wherever the summary is shown rather than left to be discovered.

/** Distinct violations kept. Past this the rarest is dropped, never the newest. */
export const MAX_KINDS = 200;

export type CspViolation = {
  /** The directive that would have blocked it — `script-src`, `style-src`… */
  directive: string;
  /** What would have been blocked: a URL, or `inline` / `eval`. */
  blocked: string;
  /** How many times this exact pair has been reported since the last restart. */
  count: number;
  firstAt: string;
  lastAt: string;
  /** One example page, so a violation can be reproduced rather than guessed at. */
  samplePage: string;
};

const seen = new Map<string, CspViolation>();

/** The browser's own report shape, both the old and the Reporting-API spelling. */
export type RawReport = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/**
 * Normalise one report into the pair that matters.
 *
 * `blocked-uri` arrives as a full URL for a host, and as the bare word `inline`
 * or `eval` for the two cases this whole exercise is about. A URL is reduced to
 * its ORIGIN: a hundred reports for a hundred paths on one CDN are one decision,
 * and keeping the paths would turn a diagnostic into a log of what visitors read.
 */
export function normalise(raw: RawReport): { directive: string; blocked: string; page: string } | null {
  // Old form: { "csp-report": { ... } }. New form: { type, body: { ... } }.
  const body = (raw["csp-report"] ?? (raw as { body?: unknown }).body ?? raw) as Record<string, unknown>;
  const directive = str(body["effective-directive"]) || str(body.effectiveDirective)
    || str(body["violated-directive"]) || str(body.violatedDirective);
  const blockedRaw = str(body["blocked-uri"]) || str(body.blockedURL);
  const page = str(body["document-uri"]) || str(body.documentURL);
  if (!directive) return null;

  let blocked = blockedRaw || "inline";
  if (/^https?:\/\//i.test(blocked)) {
    try { blocked = new URL(blocked).origin; } catch { /* keep as given */ }
  }
  // The directive can arrive as "script-src 'self' https://…" — the first token
  // is the directive; the rest is the policy that was in force and is not a fact
  // about this violation.
  return { directive: directive.split(/\s+/)[0], blocked, page: page.split("?")[0] };
}

/** Record one report. Returns the row as it now stands, or null if unusable. */
export function recordViolation(raw: RawReport, nowISO = new Date().toISOString()): CspViolation | null {
  const n = normalise(raw);
  if (!n) return null;
  const key = `${n.directive}|${n.blocked}`;
  const existing = seen.get(key);
  if (existing) {
    existing.count += 1;
    existing.lastAt = nowISO;
    return existing;
  }
  if (seen.size >= MAX_KINDS) {
    // DROP THE RAREST, NEVER THE NEWEST. A new distinct violation is the one
    // thing this exists to notice; a long tail of singletons is not.
    let rarestKey = "", rarest = Infinity;
    for (const [k, v] of seen) if (v.count < rarest) { rarest = v.count; rarestKey = k; }
    if (rarestKey) seen.delete(rarestKey);
  }
  const row: CspViolation = { directive: n.directive, blocked: n.blocked, count: 1, firstAt: nowISO, lastAt: nowISO, samplePage: n.page };
  seen.set(key, row);
  return row;
}

/** Everything seen since this instance started, commonest first. */
export function violations(): CspViolation[] {
  return [...seen.values()].sort((a, b) => b.count - a.count);
}

/**
 * The answer the owner actually wants: could we enforce this policy today?
 *
 * Deliberately conservative. "No reports" is NOT "safe to enforce" — it is
 * equally consistent with nobody having visited since the last deploy, so the
 * summary says which it cannot tell apart rather than offering a green light it
 * has not earned.
 */
export function verdict(): { safeToEnforce: boolean | null; why: string; scriptBlocking: number } {
  const all = violations();
  const scripts = all.filter((v) => v.directive.startsWith("script"));
  if (!all.length) {
    return {
      safeToEnforce: null,
      scriptBlocking: 0,
      why: "No violations have been reported to THIS instance. That is not the same as none happening: a serverless instance is recycled often and this counter starts empty each time, so an empty list is equally consistent with nobody having loaded a page since it started. Leave the report-only policy up, come back after real traffic, and read it again.",
    };
  }
  if (!scripts.length) {
    return {
      safeToEnforce: true,
      scriptBlocking: 0,
      why: `${all.length} distinct violation(s) reported and none of them is a script directive, so enforcing the script half of the strict policy would block nothing that has actually been seen. The other directives are listed below and are worth reading before enforcing those.`,
    };
  }
  return {
    safeToEnforce: false,
    scriptBlocking: scripts.length,
    why: `${scripts.length} distinct script violation(s) would be blocked today. Each one is a script the strict policy does not allow — fix or allow each before enforcing, or the site breaks for everybody at once.`,
  };
}

/** For tests, which must not inherit another test's counters. */
export function __resetCspReports(): void { seen.clear(); }

/** The sentence to quote rather than paraphrase. */
export const CSP_ROLLOUT_LAW =
  "A strict policy is published as report-only first, and enforced only when the reports say what it would break. "
  + "An empty report list is not evidence of safety — it is equally consistent with no traffic — so the verdict says so rather than claiming a green light it has not earned.";
