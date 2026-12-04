// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// WHAT WAS ACTUALLY SENT, WRITTEN DOWN.
//
// THE HOLE THIS CLOSES. The owner reported "never send any emails". Every check
// built to answer it came back healthy — the credentials authenticate, the relay
// accepts an envelope, SPF and DMARC are published, and a real message through
// the real code path returns `ok: true`. All of that was true, and none of it
// could answer the question, because THE PLATFORM KEPT NO RECORD OF ANY MESSAGE
// IT HAD EVER SENT.
//
// The only thing written down was `recordNodeSend` — an in-memory counter, per
// serverless instance, per day, that dies with the invocation. The provider's
// own queue id came back on the `250 ... queued as ...` line and was discarded.
// So "did the audit email go out on Tuesday?" had no answer anywhere in the
// system, and the honest reply to the owner was a request for another
// screenshot.
//
// This is the record. It exists to be taken to the provider's outbound log: an
// id and a timestamp turn "nothing sends" into "here are the fourteen messages
// we handed you, what did you do with them?" — which is a question a support
// desk can act on and an argument nobody has to have twice.
//
// WHAT IT DELIBERATELY DOES NOT DO:
//   • It never stores the message body. A ledger of what was said to whom is a
//     different thing with different obligations, and this only needs to answer
//     whether a message left.
//   • It never fails a send. A ledger that could stop a message from going out
//     would be worse than no ledger. Every write is best-effort and swallowed.

import { adminDb, adminConfigured } from "@/backend/firebase-admin";
import { DELIVERY_STATES, deliveryStateAfter, type DeliveryState, type Notice } from "@/shared/delivery-state";

const useDb = () => adminConfigured && Boolean(adminDb);
const COLLECTION = "email_sends";

export type SendAttempt = {
  id: string;
  /** The recipient. Already stored elsewhere for suppression, so no new exposure. */
  to: string;
  subject: string;
  /** The provider's own id — the thing to quote at their support desk. */
  providerId: string;
  /** Which sending node carried it, for a pool with more than one. */
  node: string;
  ok: boolean;
  /** Category on failure: not_configured, provider, hygiene, halted. */
  failure: string;
  /** The provider's own words, when it refused. Never a paraphrase. */
  detail: string;
  /**
   * The three addresses, written down TOGETHER.
   *
   * A send used an authenticated account, an envelope sender and a visible From
   * that were three different mailboxes, and no record anywhere held more than
   * one of them at a time. So "it says it sent, and nothing arrived" could not
   * be answered without another screenshot. Optional because rows written
   * before this existed must still read back.
   */
  headerFrom?: string;
  envelopeFrom?: string;
  at: string;

  /**
   * OUR OWN Message-ID, written down so a later notice can be JOINED to the
   * send that caused it.
   *
   * It was generated on every message and discarded. A delivery notice or a
   * feedback report quotes it, and without it the only join available was the
   * recipient's address — which cannot tell two campaigns to the same person
   * apart, so a bounce from March could suppress an address on April's list and
   * nothing would know which send earned it.
   */
  messageId?: string;

  /**
   * WHAT HAPPENED TO IT, as distinct from whether it was accepted.
   *
   * `ok` above means the relay took the bytes, and that is what was being read
   * as "delivered". This field is the honest answer: accepted / bounced /
   * complained / unconfirmed / delivered, where `unconfirmed` means nobody
   * knows and `delivered` needs positive evidence. See `shared/delivery-state.ts`.
   *
   * Optional because rows written before this existed must still read back.
   */
  state?: DeliveryState;
};

const mem: SendAttempt[] = [];
const MEM_MAX = 200;

const idFor = (to: string, at: string): string =>
  `snd_${Buffer.from(`${to}|${at}`).toString("base64url").slice(0, 40)}`;

/**
 * Write down one attempt. Never throws, never blocks, never fails a send.
 */
export async function recordAttempt(input: Omit<SendAttempt, "id">): Promise<void> {
  const row: SendAttempt = { ...input, id: idFor(input.to, input.at) };
  try {
    mem.unshift(row);
    if (mem.length > MEM_MAX) mem.length = MEM_MAX;
    if (useDb()) await adminDb!.collection(COLLECTION).doc(row.id).set(row, { merge: true });
  } catch {
    // A ledger that could stop a message going out would be worse than none.
  }
}

/**
 * The most recent attempts, newest first.
 *
 * Reads WITHOUT asserting the stored shape — the cast on `.data()` is the
 * pattern that put two crashes into production, and a row written before a field
 * existed must not take this endpoint down when somebody is using it to work out
 * why their mail is missing.
 */
/**
 * JOIN AN ASYNCHRONOUS NOTICE TO THE SEND THAT CAUSED IT.
 *
 * `messageId` first, because it identifies ONE message; the recipient is the
 * fallback and it identifies the most recent message to that person, which is
 * right far more often than it is wrong and is said to be a fallback.
 *
 * Returns the row it updated, or null when the notice belongs to no send this
 * ledger holds — which is not an error. The ledger is a bounded ring and a
 * notice can arrive days after the row aged out; silently inventing a row for it
 * would be worse than saying so.
 */
export async function markNotice(input: {
  notice: Notice;
  messageId?: string;
  to?: string;
  at?: string;
}): Promise<SendAttempt | null> {
  const id = String(input.messageId ?? "").trim();
  const to = String(input.to ?? "").trim().toLowerCase();
  const found = mem.find((r) => (id && r.messageId === id) || (!id && to && r.to.toLowerCase() === to));
  if (!found) return null;

  const acceptedAt = Date.parse(found.at);
  const noticeAt = Date.parse(input.at || new Date().toISOString());
  const hours = Number.isFinite(acceptedAt) && Number.isFinite(noticeAt)
    ? Math.max(0, (noticeAt - acceptedAt) / 3_600_000)
    : 0;

  const next = deliveryStateAfter({
    state: found.state ?? "accepted",
    notice: input.notice,
    hoursSinceAccepted: hours,
  });
  found.state = next.state;

  if (useDb()) {
    try { await adminDb!.collection(COLLECTION).doc(found.id).set({ state: next.state }, { merge: true }); }
    catch { /* the ring holds it; a ledger must never fail a send or a notice */ }
  }
  return found;
}

/**
 * Settle the rows nobody has heard anything about.
 *
 * After `CONFIRM_AFTER_HOURS` with no notice, `accepted` becomes `unconfirmed`
 * — which is a change of WORD and not of fact, and the word is the point: an
 * accepted message reads as delivered and an unconfirmed one does not.
 */
export async function settleStale(nowISO = new Date().toISOString()): Promise<number> {
  const now = Date.parse(nowISO);
  let changed = 0;
  for (const r of mem) {
    if (!r.ok) continue;
    const state = r.state ?? "accepted";
    if (state !== "accepted") continue;
    const at = Date.parse(r.at);
    if (!Number.isFinite(at) || !Number.isFinite(now)) continue;
    const next = deliveryStateAfter({ state, notice: "none", hoursSinceAccepted: (now - at) / 3_600_000 });
    if (next.state !== state) {
      r.state = next.state;
      changed++;
      if (useDb()) {
        try { await adminDb!.collection(COLLECTION).doc(r.id).set({ state: next.state }, { merge: true }); }
        catch { /* the ring holds it */ }
      }
    }
  }
  return changed;
}

export async function recentSends(limit = 20): Promise<SendAttempt[]> {
  const n = Math.min(Math.max(1, Math.round(limit)), 100);
  try {
    if (useDb()) {
      const snap = await adminDb!.collection(COLLECTION).orderBy("at", "desc").limit(n).get();
      return snap.docs.map((d) => attemptFromStored(d.data())).filter((r): r is SendAttempt => Boolean(r));
    }
  } catch {
    // Fall through to whatever this instance remembers.
  }
  return mem.slice(0, n);
}

export function attemptFromStored(raw: unknown): SendAttempt | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const to = str(r.to), at = str(r.at);
  if (!to || !at) return null;
  return {
    id: str(r.id) || idFor(to, at),
    to, at,
    subject: str(r.subject),
    providerId: str(r.providerId),
    ...(str(r.headerFrom) ? { headerFrom: str(r.headerFrom) } : {}),
    ...(str(r.envelopeFrom) ? { envelopeFrom: str(r.envelopeFrom) } : {}),
    node: str(r.node),
    ok: r.ok === true,
    failure: str(r.failure),
    detail: str(r.detail),
    ...(str(r.messageId) ? { messageId: str(r.messageId).slice(0, 200) } : {}),
    // CHECKED AGAINST THE KNOWN STATES, never carried through on trust. This
    // field decides whether a message counts as a failure, as arrived, or as
    // unknown, so a stored value of "delivered" that nothing witnessed would
    // put an invented arrival into the one report that exists to refuse them.
    ...((DELIVERY_STATES as readonly string[]).includes(str(r.state)) ? { state: str(r.state) as DeliveryState } : {}),
  };
}

export function __resetSendLedger(): void { mem.length = 0; }
