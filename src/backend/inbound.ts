// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// Inbound mail store — the receiving half of the ESP (read replies in-app).
//
// When a recipient REPLIES to a campaign, that mail arrives at the sending node
// (its MX). The node pushes each message to /api/inbound/email, which resolves
// the owning brand (by the recipient domain) and stores it here. The dashboard
// Inbox then shows every reply per brand — a unified inbox, like Brevo — without
// the user needing IMAP or a separate mail client. Bounces/auto-replies are
// filtered out upstream (they feed the suppression ledger instead).

import { createHash } from "crypto";
import { isFeedbackReport } from "@/shared/arf";
import { adminDb, adminConfigured } from "@/backend/firebase-admin";

export type InboundMessage = {
  id: string;
  brandId: string;
  from: string;        // sender email
  fromName?: string;
  to: string;          // the address it was sent to (a brand address)
  subject: string;
  snippet: string;     // short preview
  text?: string;
  html?: string;
  receivedAt: string;
  read: boolean;
  /** An out-of-office or auto-responder. Shown, flagged, and never suppressed. */
  auto?: boolean;
  /**
   * The RFC 5322 Message-ID this arrived with, kept so a reply can quote it in
   * In-Reply-To and be shown INSIDE the existing conversation rather than as a
   * new one. Threading is the strongest inbox-placement signal a sender has:
   * a receiving client keeps a thread in the tab that thread already lives in,
   * so a threaded reply to a message the recipient wrote inherits the Primary
   * placement of their own mail. It was being parsed on the way in and dropped.
   */
  messageId?: string;
};

const mem = new Map<string, InboundMessage[]>(); // brandId → messages

const hid = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 20);
const docId = (id: string) => id.replace(/\//g, "_");

export async function saveInbound(m: Omit<InboundMessage, "id" | "read"> & { id?: string }): Promise<InboundMessage> {
  const id = m.id || `${m.brandId}::${hid(`${m.from}|${m.subject}|${m.receivedAt}`)}`;
  const msg: InboundMessage = {
    id, brandId: m.brandId, from: m.from.toLowerCase(), fromName: m.fromName, auto: m.auto,
    to: m.to.toLowerCase(), subject: m.subject || "(no subject)",
    snippet: (m.snippet || m.text || "").replace(/\s+/g, " ").trim().slice(0, 240),
    text: m.text ? m.text.slice(0, 100_000) : undefined,
    html: m.html ? m.html.slice(0, 300_000) : undefined,
    receivedAt: m.receivedAt, read: false, messageId: m.messageId,
  };
  if (adminConfigured && adminDb) {
    await adminDb.collection("inbound_messages").doc(docId(id)).set(msg, { merge: true });
  } else {
    const list = mem.get(m.brandId) ?? [];
    if (!list.find((x) => x.id === id)) list.unshift(msg);
    mem.set(m.brandId, list.slice(0, 2000));
  }
  return msg;
}

/**
 * Remove every inbound message for a brand — the erasure path.
 *
 * These are REPLIES FROM REAL PEOPLE: a sender address, a subject and a body,
 * which is the most plainly personal data in the platform after the contact
 * list itself. There was no way to delete them at all, so a brand-scoped
 * erasure walked past them and the receipt still reported success.
 *
 * Returns how many messages went.
 */
export async function clearInbound(brandId: string): Promise<number> {
  const id = (brandId || "").trim();
  if (!id) return 0;
  if (adminConfigured && adminDb) {
    const snap = await adminDb.collection("inbound_messages").where("brandId", "==", id).limit(5000).get();
    for (let i = 0; i < snap.docs.length; i += 400) {
      const batch = adminDb.batch();
      for (const d of snap.docs.slice(i, i + 400)) batch.delete(d.ref);
      await batch.commit();
    }
    return snap.size;
  }
  const n = (mem.get(id) ?? []).length;
  mem.delete(id);
  return n;
}

export async function listInbound(brandId: string, limit = 200): Promise<InboundMessage[]> {
  if (adminConfigured && adminDb) {
    const snap = await adminDb.collection("inbound_messages").where("brandId", "==", brandId).limit(limit).get();
    return snap.docs.map((d) => d.data() as InboundMessage).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  }
  return (mem.get(brandId) ?? []).slice(0, limit);
}

export async function getInbound(brandId: string, id: string): Promise<InboundMessage | null> {
  if (adminConfigured && adminDb) {
    const snap = await adminDb.collection("inbound_messages").doc(docId(id)).get();
    const m = snap.exists ? (snap.data() as InboundMessage) : null;
    return m && m.brandId === brandId ? m : null;
  }
  return (mem.get(brandId) ?? []).find((x) => x.id === id) ?? null;
}

export async function markRead(brandId: string, id: string, read = true): Promise<void> {
  if (adminConfigured && adminDb) {
    const ref = adminDb.collection("inbound_messages").doc(docId(id));
    const snap = await ref.get();
    if (snap.exists && (snap.data() as InboundMessage).brandId === brandId) await ref.set({ read }, { merge: true });
  } else {
    const list = mem.get(brandId) ?? [];
    const m = list.find((x) => x.id === id);
    if (m) m.read = read;
  }
}

export async function unreadCount(brandId: string): Promise<number> {
  return (await listInbound(brandId)).filter((m) => !m.read).length;
}

/**
 * What kind of message is this?
 *
 * THREE THINGS, NOT TWO. This used to be a boolean — automated or not — and the
 * conflation caused real harm in both directions.
 *
 *   A BOUNCE says the address is dead. It belongs in the suppression ledger and
 *   nowhere else.
 *
 *   AN OUT-OF-OFFICE says the opposite: a real person received it and is on
 *   holiday. It was being treated as a bounce, and the route then scraped the
 *   first email address out of the body to suppress — so "please contact
 *   colleague@company.com while I am away" could permanently suppress a live
 *   colleague who had never bounced anything. It also meant the customer never
 *   saw the auto-reply at all, which is the complaint that started this.
 *
 *   A HUMAN REPLY goes to the Inbox.
 *
 * Only a real delivery-status notification may suppress an address.
 */
export type InboundKind = "complaint" | "bounce" | "auto-reply" | "human";

const DAEMON = /mailer-daemon|postmaster|daemon@/i;
const NOREPLY = /no-?reply|do-?not-?reply/i;
// POSTFIX'S OWN WORDING WAS MISSING, and it is the commonest bounce subject on
// the internet: "Undelivered Mail Returned to Sender". The list matched
// "undeliverable" but not "undelivered", and "returned mail" but not "mail
// returned" — so a textbook DSN fell through to the auto-reply branch and the
// dead address stayed on the list. Found by driving a real Postfix notice
// through the collector.
const DSN_SUBJECT = /delivery status notification|undeliver(?:able|ed)|mail delivery (?:failed|subsystem)|returned mail|mail returned|returned to sender|delivery (?:has failed|failure|incomplete)|failure notice|(?:message|mail) (?:not|could not be) delivered/i;
const AUTO_SUBJECT = /auto(?:matic)?[- ]?reply|out of (?:the )?office|autoresponder|away from (?:my|the) (?:desk|office)|annual leave|on holiday|vacation reply|abwesenheit|réponse automatique/i;

export function classifyInbound(
  from: string,
  to: string,
  subject: string,
  headers: Record<string, string> = {},
): { kind: InboundKind; why: string } {
  const f = (from || "").toLowerCase();
  const t = (to || "").toLowerCase();
  const s = (subject || "").toLowerCase();
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v || "").toLowerCase()]));

  // A COMPLAINT IS READ BEFORE EVERYTHING ELSE, and the reason is the same one
  // written below about delivery notices, one level further in.
  //
  // A feedback report (RFC 5965) comes from the receiving provider's own mail
  // system and is auto-submitted, so every branch under this one claimed it
  // first — it was filed as a BOUNCE when the sender looked like a daemon,
  // which records the wrong event and leaves the complaint rate at a
  // structural zero, or as an AUTO-REPLY when it did not, which suppresses
  // nothing at all. Somebody pressed "this is junk", their provider told us,
  // and it was filed next to "I am on holiday until Monday".
  //
  // The marker is STRUCTURAL — `multipart/report; report-type=feedback-report`
  // — so this branch cannot be reached by prose, and `isFeedbackReport` reads
  // nothing else. A complaint is the most damaging signal a sending domain can
  // collect and the most expensive one to misfile, in both directions.
  if (isFeedbackReport(headers)) {
    return { kind: "complaint", why: "it is an RFC 5965 feedback report: somebody reported this mail as spam" };
  }

  // WHO SENT IT IS THE STRONGEST SIGNAL, AND IT MUST BE READ FIRST.
  //
  // This used to sit BELOW the Auto-Submitted branch, and every delivery-status
  // notification is auto-submitted — RFC 3464 requires it. So a textbook DSN from
  // MAILER-DAEMON was classified by its SUBJECT alone, and any wording the list
  // below did not happen to carry came out as an "auto-reply": filed to the
  // Inbox, no suppression, the dead address left on the list for ever. A message
  // from the mail system about a message we sent is a bounce whatever else it
  // carries.
  if (DAEMON.test(f) || /^bounce@|^bounce\+|@bounces?\./.test(t)) {
    return { kind: "bounce", why: "it came from the mail system, not from a person" };
  }
  if (DSN_SUBJECT.test(s)) return { kind: "bounce", why: "the subject is a delivery-failure notice" };

  // RFC 3834 and the de-facto headers. An auto-responder that labels itself is
  // the easiest case and the most reliable — and by here it is not from the mail
  // system and does not carry a failure subject, so it is a person's autoresponder.
  const autoSubmitted = h["auto-submitted"] || "";
  if (autoSubmitted && autoSubmitted !== "no") {
    return { kind: "auto-reply", why: `the sender marked it Auto-Submitted: ${autoSubmitted}` };
  }
  if (h["x-autoreply"] || h["x-autorespond"] || h["x-auto-response-suppress"]) {
    return { kind: "auto-reply", why: "the sender's own auto-responder headers" };
  }

  if (AUTO_SUBJECT.test(s)) return { kind: "auto-reply", why: "the subject is an out-of-office or auto-reply" };
  // A no-reply sender is a machine, but it is not a failure — showing it is
  // right, suppressing the address it mentions is not.
  if (NOREPLY.test(f)) return { kind: "auto-reply", why: "the sender is a no-reply mailbox" };

  return { kind: "human", why: "no automated signature" };
}

/**
 * Kept because it shipped and callers may hold it.
 *
 * It answers the OLD question — "is this anything other than a human reply" —
 * and must never again be used to decide whether to suppress an address. Use
 * `classifyInbound` for that.
 */
export function looksAutomated(from: string, to: string, subject: string): boolean {
  return classifyInbound(from, to, subject).kind !== "human";
}
