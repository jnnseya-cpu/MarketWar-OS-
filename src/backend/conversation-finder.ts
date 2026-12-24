/**
 * CONVERSATION FINDER — the ingestion half of market listening.
 *
 * `market-listening.ts` has always been the deterministic SCORING BRAIN: give
 * it mentions and it scores sentiment, detects buying intent and returns lead
 * cards. Its own header says it "analyses only supplied mentions — it never
 * fabricates mentions, reach or sentiment". That was true and it was also the
 * gap: nothing in this platform ever SUPPLIED any. `/api/market-listening`
 * accepted mentions posted to it, so the capability existed only for a customer
 * who already had the conversations — which is the entire job.
 *
 * This module is the missing fetcher. It reads two PUBLIC, KEYLESS sources —
 * Reddit's search JSON and Hacker News via Algolia — normalises what they
 * return into the existing `Mention` shape, and keeps the permalink so a reply
 * has somewhere to go. It then hands those mentions to the EXISTING
 * `detectLeads` rather than scoring them a second time.
 *
 * THE THREE RULES THIS MODULE IS BUILT ON
 *
 * 1. A conversation is only ever REPORTED, never INVENTED. If a source is
 *    unreachable the result says so for that source and returns nothing for it.
 *    There is no "representative example", no filler, no demo row mixed into a
 *    live answer. A customer acting on a fabricated thread finds a dead link,
 *    and every number we ever showed them becomes suspect.
 *
 * 2. The count is whatever was actually found. The competitor this was built
 *    against advertises "15 relevant conversations daily". We cap at a target
 *    and report the real number against it; a quiet week returns four and says
 *    four. `TARGET_PER_DAY` is a ceiling on work, never a promise of volume.
 *
 * 3. Nothing is sent. This module finds and ranks; the reply is DRAFTED by the
 *    `conversation-responder` agent and queued for a human. Posting into
 *    someone else's thread under an unreviewed draft is how a brand gets banned
 *    from the one community that was working for it.
 */

import { blockedUrlReason } from "@/shared/net-guard";
import { detectLeads, type LeadCard, type Mention } from "@/backend/market-listening";

export const CONVERSATION_LAW =
  "A conversation is reported, never invented: if a source cannot be reached the result says so and returns nothing for it. The count is whatever was actually found — the daily target is a ceiling on work, never a promise of volume. Nothing is posted: replies are drafted and wait for a human.";

/** The sources that need no key, no OAuth app and no paid plan. */
export const CONVERSATION_SOURCES = ["reddit", "hackernews"] as const;
export type ConversationSource = (typeof CONVERSATION_SOURCES)[number];

/**
 * A ceiling on how much work one sweep does, NOT a volume promise. Fifteen is
 * the number the category advertises; it is here so a sweep stops, not so a
 * report can claim it.
 */
export const TARGET_PER_DAY = 15;

/** Per-source fetch ceiling, so one noisy query cannot run the whole budget. */
const PER_SOURCE_CAP = 25;

/** Longest post body we keep. Intent lives in the first paragraph. */
const MAX_TEXT = 1200;

/** A single source is never allowed to hold the whole sweep open. */
const DEFAULT_TIMEOUT_MS = 12_000;

const BASES: Record<ConversationSource, string> = {
  reddit: "https://www.reddit.com",
  hackernews: "https://hn.algolia.com",
};

export type FoundConversation = {
  /** Shaped for `detectLeads`, which is the existing scorer. */
  mention: Mention;
  /** Where a human goes to reply. Always absolute, always on the source. */
  url: string;
  /** ISO 8601, from the source's own timestamp. */
  createdAt: string;
  /** Thread title, so a reply can be read in context. */
  title: string;
  source: ConversationSource;
};

export type SourceOutcome = {
  source: ConversationSource;
  ok: boolean;
  found: number;
  /** Plain-English reason when `ok` is false. Never silently empty. */
  note: string;
};

export type FindResult = {
  conversations: FoundConversation[];
  sources: SourceOutcome[];
  /**
   * Threads that matched but were held back because this brand has already been
   * shown them. Reported rather than swallowed: a sweep returning nothing
   * because the list is well worked and one returning nothing because the
   * market went quiet look identical, and only one of them is a problem.
   */
  alreadySeen: number;
  /** The honest headline: what was found, out of what was attempted. */
  note: string;
};

export type FindOptions = {
  /** Search terms. Each is queried against each source. */
  queries: string[];
  /** Ceiling for this sweep. Defaults to `TARGET_PER_DAY`. */
  target?: number;
  /** Injected in tests, which drive real sockets rather than a mocked module. */
  fetchImpl?: typeof fetch;
  /** Test-only base overrides. Production always uses `BASES`. */
  bases?: Partial<Record<ConversationSource, string>>;
  timeoutMs?: number;
  /**
   * Mention ids this brand has ALREADY been shown (`conversation-sweeps.ts`).
   *
   * Excluded here rather than filtered by the caller, and that placement is the
   * point: the `target` ceiling must count NEW conversations. Filter afterwards
   * and a brand whose first fifteen hits are all repeats gets an empty list and
   * is told the ceiling was reached.
   */
  exclude?: ReadonlySet<string>;
};

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

/**
 * One guarded JSON read.
 *
 * The URL is built here from a fixed base and an encoded query, so it is not
 * attacker-chosen — but it still passes `blockedUrlReason`, because "the caller
 * cannot reach this" is a property worth asserting rather than assuming, and
 * because the test bases are loopback and have to be allowed deliberately.
 */
async function readJson(
  url: string,
  opts: { fetchImpl: typeof fetch; timeoutMs: number; allowLoopback: boolean },
): Promise<{ ok: true; body: unknown } | { ok: false; reason: string }> {
  const blocked = blockedUrlReason(url, { allowLoopback: opts.allowLoopback });
  if (blocked) return { ok: false, reason: blocked };

  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), opts.timeoutMs);
  try {
    const res = await opts.fetchImpl(url, {
      signal: control.signal,
      redirect: "follow",
      headers: {
        // Identifies the client without naming a customer, a brand or a person.
        "User-Agent": "MarketWarOS-ConversationFinder/1.0",
        Accept: "application/json",
      },
    });
    if (!res.ok) return { ok: false, reason: `${new URL(url).host} answered HTTP ${res.status}.` };
    // Annotated `unknown`, never asserted into a shape. Every field is read
    // through `asRecord`/`str`/`num` below, so a source that changes its
    // response silently yields nothing rather than a confident wrong answer.
    const body: unknown = await res.json();
    return { ok: true, body };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    const timedOut = /abort/i.test(why);
    return {
      ok: false,
      reason: timedOut
        ? `${new URL(url).host} did not answer within ${opts.timeoutMs}ms.`
        : `${new URL(url).host} could not be reached: ${why}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Normalising
// ---------------------------------------------------------------------------

/**
 * HN serves comment bodies as HTML. Tags are stripped and entities decoded so
 * the intent matcher sees words rather than markup — a post reading
 * "we&#x27;re looking for" must match the same phrase as a plain-text one.
 */
export function plainText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    // BOTH ENDS OF THE PARAGRAPH TAG, and the opening one is the one that
    // matters. Hacker News serves comment bodies with UNCLOSED `<p>` as the
    // separator — "…what kills it<p>anything under $100…" — so handling only
    // `</p>` let the generic tag-strip below delete it with no space, and two
    // sentences became "kills itanything". Found by reading a rendered card,
    // not by any assertion: the text was still present and still parsed.
    .replace(/<\s*\/?\s*p[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    // Ampersand LAST, so "&amp;lt;" decodes to "&lt;" and not to "<".
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function clip(s: string): string {
  return s.length <= MAX_TEXT ? s : `${s.slice(0, MAX_TEXT).trimEnd()}…`;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Reddit's `/search.json` → the shape the scorer already understands. */
export function parseReddit(body: unknown, base: string): FoundConversation[] {
  const root = asRecord(body);
  const data = asRecord(root?.data);
  const children = Array.isArray(data?.children) ? data.children : [];
  const out: FoundConversation[] = [];
  for (const child of children) {
    const d = asRecord(asRecord(child)?.data);
    if (!d) continue;
    const id = str(d.id);
    const permalink = str(d.permalink);
    if (!id || !permalink) continue;
    // Adult subreddits are never a brand's reply opportunity.
    if (d.over_18 === true) continue;
    const title = str(d.title);
    const selftext = plainText(str(d.selftext));
    // Title AND body, because the intent phrase is as often in the title.
    const text = clip([title, selftext].filter(Boolean).join("\n").trim());
    if (!text) continue;
    const created = num(d.created_utc);
    out.push({
      mention: {
        id: `reddit:${id}`,
        text,
        source: "reddit",
        author: str(d.author) || "unknown",
        // `engagement` is upvotes + comments. It is deliberately NOT written to
        // `authorReach`, which means follower count: a popular post is not a
        // popular author, and the scorer reads the two differently.
        engagement: num(d.score) + num(d.num_comments),
      },
      url: new URL(permalink, base).toString(),
      createdAt: created > 0 ? new Date(created * 1000).toISOString() : "",
      title: title || `r/${str(d.subreddit) || "reddit"}`,
      source: "reddit",
    });
  }
  return out;
}

/** Hacker News via Algolia → the same shape. */
export function parseHackerNews(body: unknown): FoundConversation[] {
  const root = asRecord(body);
  const hits = Array.isArray(root?.hits) ? root.hits : [];
  const out: FoundConversation[] = [];
  for (const hit of hits) {
    const h = asRecord(hit);
    if (!h) continue;
    const id = str(h.objectID);
    if (!id) continue;
    const text = clip(plainText(str(h.comment_text) || str(h.story_text) || str(h.title)));
    if (!text) continue;
    out.push({
      mention: {
        id: `hackernews:${id}`,
        text,
        source: "forum",
        author: str(h.author) || "unknown",
        engagement: num(h.points) + num(h.num_comments),
      },
      url: `https://news.ycombinator.com/item?id=${encodeURIComponent(id)}`,
      createdAt: str(h.created_at),
      title: str(h.story_title) || str(h.title) || "Hacker News",
      source: "hackernews",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

function sourceUrl(source: ConversationSource, base: string, query: string, limit: number): string {
  const q = encodeURIComponent(query);
  if (source === "reddit") {
    return `${base}/search.json?q=${q}&sort=new&limit=${limit}&t=week&raw_json=1&include_over_18=off`;
  }
  return `${base}/api/v1/search_by_date?query=${q}&tags=comment&hitsPerPage=${limit}`;
}

/**
 * Find real public conversations for a set of search terms.
 *
 * Every source is attempted for every query; failures are recorded per source
 * and never collapse the whole sweep. Duplicates are removed by mention id, so
 * a post matching two of the queries is one conversation and not two.
 */
export async function findConversations(opts: FindOptions): Promise<FindResult> {
  const queries = opts.queries.map((q) => q.trim()).filter(Boolean).slice(0, 8);
  const target = Math.max(1, Math.min(opts.target ?? TARGET_PER_DAY, 100));
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const bases = { ...BASES, ...(opts.bases ?? {}) };
  // Loopback is only ever reachable when a test has pointed a base at one.
  const allowLoopback = Object.values(opts.bases ?? {}).some((b) => /127\.0\.0\.1|localhost|\[::1\]/.test(String(b)));

  if (queries.length === 0) {
    return {
      conversations: [],
      sources: [],
      alreadySeen: 0,
      note: "No search terms were given, so no source was called and nothing was found.",
    };
  }

  // Seeded with what this brand has already been shown, so one set answers both
  // "did I just add this?" and "have they seen it before?". Two sets here would
  // be two chances to check only one of them.
  const seen = new Set<string>(opts.exclude ?? []);
  const alreadySeen = seen.size;
  let skippedAsSeen = 0;
  const conversations: FoundConversation[] = [];
  const sources: SourceOutcome[] = [];

  for (const source of CONVERSATION_SOURCES) {
    let found = 0;
    const failures: string[] = [];
    for (const query of queries) {
      if (conversations.length >= target) break;
      const url = sourceUrl(source, bases[source], query, PER_SOURCE_CAP);
      const res = await readJson(url, { fetchImpl, timeoutMs, allowLoopback });
      if (!res.ok) {
        failures.push(res.reason);
        continue;
      }
      const parsed = source === "reddit" ? parseReddit(res.body, bases[source]) : parseHackerNews(res.body);
      for (const c of parsed) {
        if (conversations.length >= target) break;
        if (seen.has(c.mention.id)) {
          // ONLY a thread shown on a PREVIOUS sweep counts here. The same set
          // also holds ids added seconds ago by an earlier query in this very
          // sweep, and counting those would inflate "you have seen these
          // before" with threads nobody has seen at all.
          if (opts.exclude?.has(c.mention.id)) skippedAsSeen += 1;
          continue;
        }
        seen.add(c.mention.id);
        conversations.push(c);
        found += 1;
      }
    }
    const everySucceeded = failures.length === 0;
    sources.push({
      source,
      ok: everySucceeded,
      found,
      note: everySucceeded
        ? `${found} conversation(s) read from ${source}.`
        : // The reason is kept verbatim: "nothing found" and "could not look"
          // are different answers and a customer is owed the difference.
          `${source} could not be read for ${failures.length} of ${queries.length} term(s): ${failures[0]}`,
    });
  }

  const reachable = sources.filter((s) => s.ok).length;
  return {
    conversations,
    sources,
    alreadySeen: skippedAsSeen,
    note:
      `Found ${conversations.length} NEW public conversation(s) against a ceiling of ${target}, from ${reachable} of ${CONVERSATION_SOURCES.length} source(s).` +
      (skippedAsSeen > 0
        ? ` ${skippedAsSeen} more matched but you have already been shown them.`
        : "") +
      (alreadySeen > 0 && conversations.length === 0 && skippedAsSeen === 0
        ? " Nothing new and nothing repeated — this is the market being quiet, not the list being worked through."
        : "") +
      (reachable < CONVERSATION_SOURCES.length
        ? " A source that could not be read contributes nothing — it is never filled in with examples."
        : ""),
  };
}

// ---------------------------------------------------------------------------
// Ranking — reusing the scorer that already exists
// ---------------------------------------------------------------------------

/** A lead card with the thread it came from, so a reply has a destination. */
export type ReplyTarget = LeadCard & {
  url: string;
  createdAt: string;
  title: string;
  sourceName: ConversationSource;
};

/**
 * Rank found conversations with `detectLeads` — the SAME scorer the posted-
 * mentions path has always used — and join the permalink back on by mention id.
 *
 * Writing a second ranker here would have produced two definitions of "buying
 * intent" that drift apart, which is the defect this repository keeps logging.
 */
export function rankConversations(
  found: FoundConversation[],
  competitors: string[] = [],
): { targets: ReplyTarget[]; note: string } {
  const byId = new Map(found.map((f) => [f.mention.id, f]));
  const { leads, note } = detectLeads(found.map((f) => f.mention), competitors);
  const targets: ReplyTarget[] = [];
  for (const lead of leads) {
    const origin = byId.get(lead.mentionId);
    // A lead whose thread we cannot link to is dropped, not guessed at: a reply
    // with nowhere to go is not a reply.
    if (!origin) continue;
    targets.push({
      ...lead,
      url: origin.url,
      createdAt: origin.createdAt,
      title: origin.title,
      sourceName: origin.source,
    });
  }
  return { targets, note };
}
