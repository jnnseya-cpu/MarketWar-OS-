// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

/**
 * WHAT THIS BRAND HAS ALREADY BEEN SHOWN.
 *
 * `conversation-finder.ts` finds real public threads carrying buying intent.
 * Run it twice and it returns the same threads twice, because its de-duplication
 * is per-sweep: it knows what it has seen in the last ten seconds and nothing
 * about yesterday. For a one-off search that is correct. For the thing the
 * product actually promises — "the conversations worth replying to today" — it
 * is the whole defect: on day two the customer re-reads yesterday's list, cannot
 * tell what is new, and pays for a draft of a reply they already drafted.
 *
 * So this is the memory. One document per brand, holding the mention ids already
 * surfaced and when. The finder is given that set and excludes it, which means
 * the daily ceiling counts NEW conversations rather than rows.
 *
 * WHY NO CRON. The obvious move is a nightly sweep, and this deliberately does
 * not add one. Twelve crons already exist on this deployment and all twelve are
 * dark for want of `CRON_SECRET` — a thirteenth would not run either, and a
 * scheduled job that has never executed reads as a capability in the next audit.
 * It is also the wrong shape for the money: a nightly sweep spends a customer's
 * ACUs on drafts for a day they may not log in. With this memory in place,
 * opening the page and pressing the button gives exactly what the promise says —
 * what is new since last time — and spends only when somebody is there to read
 * it. The cron becomes a five-line addition the day the secret is set.
 *
 * TWO HONEST BOUNDS, both stated because a memory that silently forgets is worse
 * than one that never remembered:
 *
 *   • THIRTY DAYS. An id older than that is dropped, and the thread can surface
 *     again. That is deliberate rather than a limitation — a month-old thread is
 *     not a live reply opportunity, and if it has resurfaced in a search it is
 *     because somebody is posting in it again.
 *   • SIX HUNDRED IDS. Past that the oldest go first, so a brand sweeping very
 *     broad terms loses its oldest memory rather than growing a document without
 *     limit. `remembered` is returned on every call so a surface can say so.
 */

import { adminDb, adminConfigured } from "@/backend/firebase-admin";

const COLLECTION = "conversation_sweeps";
const useDb = () => Boolean(adminConfigured && adminDb);

/** Older than this and a thread is a fresh opportunity again, not a repeat. */
export const REMEMBER_DAYS = 30;
/** Hard ceiling on one brand's memory, so a document cannot grow for ever. */
export const MAX_REMEMBERED = 600;

const REMEMBER_MS = REMEMBER_DAYS * 24 * 60 * 60 * 1000;

/** brandId → (mentionId → epoch ms). Zero-config demo keeps working with no Firestore. */
const mem = new Map<string, Map<string, number>>();

export type SweepState = {
  /** When this brand last completed a sweep. Null means never. */
  lastSweepAt: string | null;
  /** How many ids are currently remembered, after pruning. */
  remembered: number;
};

type StoredSweep = { seen?: Record<string, number>; lastSweepAt?: string };

function prune(seen: Map<string, number>, now: number): Map<string, number> {
  const cutoff = now - REMEMBER_MS;
  // Oldest first, so the ceiling drops the stalest rather than an arbitrary one.
  const live = [...seen.entries()].filter(([, at]) => at > cutoff).sort((a, b) => a[1] - b[1]);
  const kept = live.length > MAX_REMEMBERED ? live.slice(live.length - MAX_REMEMBERED) : live;
  return new Map(kept);
}

async function read(brandId: string): Promise<{ seen: Map<string, number>; lastSweepAt: string | null }> {
  const id = (brandId || "").trim();
  if (!id) return { seen: new Map(), lastSweepAt: null };
  if (useDb()) {
    const snap = await adminDb!.collection(COLLECTION).doc(id).get();
    if (!snap.exists) return { seen: new Map(), lastSweepAt: null };
    const data = (snap.data() || {}) as StoredSweep;
    const seen = new Map<string, number>();
    for (const [k, v] of Object.entries(data.seen || {})) {
      if (typeof v === "number" && Number.isFinite(v)) seen.set(k, v);
    }
    return { seen, lastSweepAt: typeof data.lastSweepAt === "string" ? data.lastSweepAt : null };
  }
  return { seen: new Map(mem.get(id) || new Map()), lastSweepAt: memLastSweep.get(id) ?? null };
}

/** Memory-mode companion to `mem`, kept beside it rather than inside the id map. */
const memLastSweep = new Map<string, string | null>();

/**
 * The mention ids this brand has already been shown, pruned to the live window.
 *
 * Returned as a Set because that is what the finder takes — handing back an
 * array would make every caller build the same Set, and one of them would
 * eventually use `.includes` inside a loop.
 */
export async function rememberedIds(brandId: string, now = Date.now()): Promise<Set<string>> {
  const { seen } = await read(brandId);
  return new Set(prune(seen, now).keys());
}

/** When this brand last swept, and how much it currently remembers. */
export async function sweepState(brandId: string, now = Date.now()): Promise<SweepState> {
  const { seen, lastSweepAt } = await read(brandId);
  return { lastSweepAt, remembered: prune(seen, now).size };
}

/**
 * Record that these conversations have now been shown.
 *
 * Called AFTER a sweep returns, never before: an id written up front would be
 * suppressed from every future sweep even though a failure meant nobody ever
 * saw it. An id already remembered keeps its ORIGINAL timestamp, so re-seeing a
 * thread does not extend its thirty days indefinitely — otherwise a thread that
 * keeps matching would never age out and could never resurface.
 */
export async function recordSweep(brandId: string, mentionIds: readonly string[], now = Date.now()): Promise<SweepState> {
  const id = (brandId || "").trim();
  if (!id) return { lastSweepAt: null, remembered: 0 };

  const { seen } = await read(id);
  for (const mid of mentionIds) {
    if (typeof mid === "string" && mid && !seen.has(mid)) seen.set(mid, now);
  }
  const kept = prune(seen, now);
  const lastSweepAt = new Date(now).toISOString();

  if (useDb()) {
    await adminDb!.collection(COLLECTION).doc(id).set(
      { brandId: id, seen: Object.fromEntries(kept), lastSweepAt },
      { merge: false }, // a full replace, so pruning actually shrinks the document
    );
  } else {
    mem.set(id, kept);
    memLastSweep.set(id, lastSweepAt);
  }
  return { lastSweepAt, remembered: kept.size };
}

/** Test seam. Never called by product code. */
export function __resetSweeps(): void {
  mem.clear();
  memLastSweep.clear();
}
