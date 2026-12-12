// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// Email delivery events — the feedback loop that makes sending self-correcting.
//
// Every message carries a signed tracking token. A 1x1 pixel records OPENs; link
// wrappers record CLICKs; the sending node / provider posts BOUNCE and COMPLAINT
// events to the webhook. All land here as append-only events keyed per brand, and
// bounces/complaints/unsubscribes AUTO-POPULATE the suppression ledger so the
// platform never contacts a dead or hostile address again (the zero-bounce
// doctrine, now driven by real telemetry instead of pre-send hygiene alone).
//
// Tokens are HMAC-signed with EMAIL_TRACKING_SECRET so open/click endpoints can't
// be forged to poison a brand's stats or suppress a rival's list.

import { createHash, createHmac, timingSafeEqual } from "crypto";
import { secretOrEmpty } from "@/backend/secret-source";
import { sealToken, openToken, isOpaqueToken } from "@/backend/opaque-token";
import { FieldPath } from "firebase-admin/firestore";
import { timed } from "@/backend/store-health";

/** One page of suppressions. The COMPLETE set is always returned; this is only how it is fetched. */
const SUPPRESSION_PAGE = 1000;
import { adminDb, adminConfigured } from "@/backend/firebase-admin";
import { suppress } from "@/backend/email";
import { siteOrigin } from "@/shared/site";

export type EmailEventType = "sent" | "open" | "click" | "bounce" | "complaint" | "unsubscribe";

export type EmailEvent = {
  id: string;
  brandId: string;
  email: string;
  type: EmailEventType;
  at: string;
  campaign?: string;
  url?: string;      // for clicks
  meta?: Record<string, string>;
};

const mem: EmailEvent[] = [];
const MEM_CAP = 5000;

// NO LITERAL FALLBACK. This used to end in `|| "mw-dev-tracking-secret"`, a
// string in a public repository — so with the variable unset, which was the
// default, anybody who could read the source could mint a token for any brand
// and any address: forge opens and clicks, poison the deliverability figures,
// unsubscribe anybody from anybody. In production a missing key now REFUSES
// (see `secret-source.ts`); in development it is random per process.
//
// `CRON_SECRET` is no longer accepted as a stand-in either. One secret doing
// two jobs means rotating the scheduler credential silently invalidates every
// tracking link already in somebody's inbox.
const SECRET = () => secretOrEmpty("EMAIL_TRACKING_SECRET");

// --- OPAQUE TRACKING TOKEN ---------------------------------------------------
//
// This used to be `base64url("brandId|email|campaign") + "." + hmac`. The HMAC
// stopped forgery and did nothing about reading: base64 is an encoding, not a
// cipher, so the recipient's address travelled in cleartext inside every open
// pixel, every wrapped link and every unsubscribe URL — into our access logs,
// into every proxy on the way, into the Referer of anything the click
// redirector forwarded to, and into the body of any message that got forwarded
// on. `backend/crypto.ts` encrypts those same addresses at rest per tenant,
// which the query string then undid for anyone who could read a log.
//
// Now it is sealed with AES-256-GCM (`backend/opaque-token.ts`). The tag
// authenticates, so the separate HMAC is gone rather than kept alongside.
/** Purpose label — binds these tokens to this endpoint family and no other. */
const TRACKING_PURPOSE = "email-tracking";

export function signToken(brandId: string, email: string, campaign = ""): string {
  return sealToken([brandId, email.toLowerCase(), campaign], TRACKING_PURPOSE, SECRET());
}

/**
 * Read a tracking token, sealed or legacy.
 *
 * THE LEGACY READER STAYS, AND IT IS NOT LAZINESS. Messages already delivered
 * carry the old format, and one of the things those links do is UNSUBSCRIBE.
 * Refusing them would mean a recipient who asks to be removed is told the link
 * is invalid — which is a worse outcome than the disclosure being fixed, and
 * under the Gmail and Yahoo bulk-sender rules a working one-click unsubscribe is
 * not optional. Nothing new is ever minted in the old format, so the exposure
 * stops immediately and the mail already in people's inboxes keeps working.
 */
export function verifyToken(token: string): { brandId: string; email: string; campaign: string } | null {
  // NO KEY, NOTHING VERIFIES. The sealed path is refused by `openToken`, but
  // the legacy HMAC reader below builds its own comparison and would otherwise
  // accept a signature computed with an empty key — which anybody can compute.
  if (!SECRET()) return null;
  if (isOpaqueToken(token)) {
    const parts = openToken(token, TRACKING_PURPOSE, SECRET());
    if (!parts) return null;
    const [brandId, email, ...rest] = parts;
    if (!brandId || !email) return null;
    // The remainder is rejoined rather than indexed, so a campaign containing
    // the separator survives — the legacy parser dropped everything past the
    // third field.
    return { brandId, email, campaign: rest.join("") };
  }

  // --- legacy: base64url(brandId|email|campaign).hmac24 ---
  const [b64, sig] = (token || "").split(".");
  if (!b64 || !sig) return null;
  const expected = createHmac("sha256", SECRET()).update(b64).digest("base64url").slice(0, 24);
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  } catch { return null; }
  try {
    const [brandId, email, campaign] = Buffer.from(b64, "base64url").toString("utf8").split("|");
    if (!brandId || !email) return null;
    return { brandId, email, campaign: campaign || "" };
  } catch { return null; }
}

const evId = (e: Pick<EmailEvent, "brandId" | "email" | "type" | "at">) =>
  `${e.brandId}::${e.type}::${e.email.toLowerCase()}::${e.at}`;

export async function recordEvent(ev: Omit<EmailEvent, "id">): Promise<void> {
  const e: EmailEvent = { ...ev, email: ev.email.toLowerCase(), id: evId(ev) };
  if (adminConfigured && adminDb) {
    await adminDb.collection("email_events").doc(e.id.replace(/\//g, "_")).set(e, { merge: true });
  } else {
    mem.push(e);
    if (mem.length > MEM_CAP) mem.splice(0, mem.length - MEM_CAP);
  }
  // WHO IS THIS SUPPRESSION FOR — this brand, or everybody?
  //
  // All three used to do both, and the global half is what made one tenant's
  // unsubscribe silence every other tenant (see `hardFailureLedger` in
  // `email.ts`). They are not the same fact:
  //
  //   • bounce / complaint — the mailbox is dead, or its owner reported mail
  //     from our IPs as spam. Every tenant sends through those same IPs, so the
  //     damage is shared and so is the suppression.
  //   • unsubscribe — "stop sending me YOUR campaigns". It says nothing about a
  //     different business the same person may have genuinely subscribed to.
  //     Per-brand only, which is what the durable row already was.
  //
  // THE PER-BRAND ROW IS WRITTEN FOR ALL THREE, so nothing is weakened: the
  // campaign send, the preview and list health each load `suppressedEmails(brandId)`
  // separately and independently of the in-memory set, which is why an
  // unsubscribe still cannot be mailed by the brand it was given to.
  if (ev.type === "bounce" || ev.type === "complaint") suppress(e.email);
  if (ev.type === "bounce" || ev.type === "complaint" || ev.type === "unsubscribe") {
    await addSuppression(e.brandId, e.email, ev.type);
  }
}

/**
 * PSEUDONYMISE THIS BRAND'S EVENTS — the erasure path for a store that must be
 * KEPT but must stop identifying anybody.
 *
 * WHY THIS IS NOT A FIELD DELETE, and the generic one would have been wrong.
 * The data register's first version said "strip the email field". Two problems,
 * and a driver found both:
 *
 *   1. THE ADDRESS IS IN THE DOCUMENT ID. `evId` builds it as
 *      `brandId::type::email::at`, so clearing the field leaves the recipient's
 *      address sitting in the primary key. An anonymisation that leaves the
 *      identifier in the key is not an anonymisation — it is a rename.
 *   2. CLEARING IT WOULD BREAK THE NUMBERS IT EXISTS TO PROTECT. `eventStats`
 *      counts recipients, not pixel loads: `sentUnique` is the size of a set of
 *      addresses. Blank them all and every recipient collapses into one, so
 *      every open rate on the platform would read as impossible and be
 *      withheld — for every brand, because the ledger is shared.
 *
 * So the address is replaced by a STABLE HASH of itself. The row keeps its
 * statistical value (two events from the same person still match, so unique
 * counts survive), the address is gone, and the hash cannot be reversed to it
 * — there is no address list to try it against, because that list is what was
 * just erased.
 *
 * Returns how many events were rewritten, which is what the erasure receipt
 * reports. In demo mode it rewrites the in-memory ledger, because an erasure
 * that only works with Firestore configured is an erasure that reported
 * success and did nothing — which is exactly what the receipt used to say.
 */
const EVENT_TYPES = new Set<EmailEventType>(["sent", "open", "click", "bounce", "complaint", "unsubscribe"]);

/**
 * Read a STORED event, checking it rather than asserting it.
 *
 * A `d.data() as EmailEvent` is the programmer promising the compiler something
 * nobody verified, and the one caller that needed it here is the erasure path —
 * where a malformed row must not be silently rewritten into a new document id
 * built from undefined. A row that does not check is left exactly as it is and
 * reported as not rewritten.
 */
function eventFromStored(data: unknown): EmailEvent | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Partial<EmailEvent>;
  if (typeof d.id !== "string" || !d.id) return null;
  if (typeof d.brandId !== "string" || !d.brandId) return null;
  if (typeof d.email !== "string" || !d.email) return null;
  if (typeof d.at !== "string" || !d.at) return null;
  if (typeof d.type !== "string" || !EVENT_TYPES.has(d.type as EmailEventType)) return null;
  return { ...d, id: d.id, brandId: d.brandId, email: d.email, at: d.at, type: d.type as EmailEventType };
}

export async function pseudonymiseBrandEvents(brandId: string): Promise<number> {
  const id = (brandId || "").trim();
  if (!id) return 0;
  const anon = (email: string) => `anon:${createHash("sha256").update(`mw-event|${email.toLowerCase()}`).digest("hex").slice(0, 24)}`;
  const already = (email: string) => email.startsWith("anon:");

  if (adminConfigured && adminDb) {
    const snap = await adminDb.collection("email_events").where("brandId", "==", id).limit(10_000).get();
    let n = 0;
    const col = adminDb.collection("email_events");
    for (let i = 0; i < snap.docs.length; i += 300) {
      const batch = adminDb.batch();
      for (const d of snap.docs.slice(i, i + 300)) {
        const e = eventFromStored(d.data());
        if (!e || already(e.email)) continue;
        const next: EmailEvent = { ...e, email: anon(e.email) };
        next.id = evId(next);
        // The key carried the address, so the document MOVES rather than being
        // patched: written under its new id, then the old one deleted.
        batch.set(col.doc(next.id.replace(/\//g, "_")), next, { merge: false });
        batch.delete(d.ref);
        n++;
      }
      await batch.commit();
    }
    return n;
  }

  let n = 0;
  for (const e of mem) {
    if (e.brandId !== id || !e.email || already(e.email)) continue;
    e.email = anon(e.email);
    e.id = evId(e);
    n++;
  }
  return n;
}

// Persistent suppression (survives process restarts; the in-memory ledger in
// email.ts is the fast path, this is the durable record consulted on send).
export async function addSuppression(brandId: string, email: string, reason: string): Promise<void> {
  const rec = { brandId, email: email.toLowerCase(), reason, at: nowISO() };
  const id = `${brandId}::${rec.email}`.replace(/\//g, "_");
  if (adminConfigured && adminDb) await adminDb.collection("email_suppressions").doc(id).set(rec, { merge: true });
  else memSuppress.add(`${brandId}::${rec.email}`);
}

const memSuppress = new Set<string>();

export async function isSuppressed(brandId: string, email: string): Promise<boolean> {
  const key = `${brandId}::${email.toLowerCase()}`;
  if (adminConfigured && adminDb) {
    const snap = await adminDb.collection("email_suppressions").doc(key.replace(/\//g, "_")).get();
    return snap.exists;
  }
  return memSuppress.has(key);
}

/**
 * EVERY suppressed address for this brand. All of them, always.
 *
 * THIS WAS CAPPED AT 5,000 AND THE CAP WAS SILENT. A brand with six thousand
 * unsubscribes got a set of five thousand, and the send path — which filters
 * against exactly this set — then mailed the other thousand. People who had
 * asked not to be contacted, contacted, because a default argument truncated the
 * list that exists to stop it. Nothing anywhere said the set was partial.
 *
 * That is not a performance trade-off, it is a compliance failure with a number
 * on it, and it gets worse as a customer's list gets better. So it pages the
 * whole collection the way `listContacts` does, and there is no limit argument
 * left for a caller to get wrong.
 *
 * No try/catch ON PURPOSE: if this read fails, the caller must NOT proceed as
 * though nobody is suppressed. The send path already relies on that — it has no
 * catch either, so a refused read fails the campaign instead of mailing people
 * who opted out. Fail closed; see shared/store-failure.ts.
 */
export async function suppressedEmails(brandId: string): Promise<Set<string>> {
  if (adminConfigured && adminDb) {
    const out = new Set<string>();
    const base = adminDb.collection("email_suppressions").where("brandId", "==", brandId).orderBy(FieldPath.documentId());
    let cursor: string | undefined;
    for (;;) {
      const page = cursor ? base.startAfter(cursor).limit(SUPPRESSION_PAGE) : base.limit(SUPPRESSION_PAGE);
      const snap = await timed("suppressions.page", () => page.get());
      if (snap.empty) break;
      for (const d of snap.docs) {
        const email = (d.data() as { email?: string }).email;
        if (email) out.add(String(email).toLowerCase());
      }
      if (snap.size < SUPPRESSION_PAGE) break;
      cursor = snap.docs[snap.docs.length - 1].id;
    }
    return out;
  }
  return new Set([...memSuppress].filter((k) => k.startsWith(`${brandId}::`)).map((k) => k.split("::")[1].toLowerCase()));
}

// Aggregated engagement stats for a brand (for the Email Center dashboard).
/** The raw ledger for one brand — the same rows eventStats aggregates. */
export async function brandEvents(brandId: string, limit = 10000): Promise<EmailEvent[]> {
  if (adminConfigured && adminDb) {
    const snap = await adminDb.collection("email_events").where("brandId", "==", brandId).limit(limit).get();
    return snap.docs.map((d) => d.data() as EmailEvent);
  }
  return mem.filter((e) => e.brandId === brandId);
}

/**
 * A RATE OVER 100% IS PROOF THE LEDGER IS INCOMPLETE, NOT PROOF OF ENGAGEMENT.
 *
 * Reported from the live platform: "Open and click rates (270%, 200%) are
 * suspicious and indicate a tracking anomaly". They did, and the deliverability
 * agent was right to distrust them — but the platform printed them anyway, as
 * percentages, on a product whose entire argument is that it does not publish
 * numbers it has not earned.
 *
 * TWO CAUSES, BOTH REAL:
 *
 *   1. Opens were deduplicated per address and SENDS WERE NOT. One recipient
 *      counted once in the numerator; one send counted once per event. Different
 *      populations, divided by each other.
 *   2. The in-memory event ledger is capped and evicts OLDEST-FIRST. A send is
 *      recorded before the open it produces, so the cap eats the denominator and
 *      keeps the numerator. While Firebase Admin was down — all last week — that
 *      memory path was the only store there was.
 *
 * So the honest answer when openers exceed senders is not a bigger number. It is
 * `null`, and a sentence saying the ledger cannot support a rate. A percentage
 * nobody can defend discredits every true number beside it.
 */
export async function eventStats(brandId: string): Promise<{ sent: number; open: number; click: number; bounce: number; complaint: number; unsubscribe: number; machineOpen: number; machineClick: number; sentUnique: number; openRate: number | null; clickRate: number | null; ratesNote: string }> {
  let events: EmailEvent[];
  if (adminConfigured && adminDb) {
    const snap = await adminDb.collection("email_events").where("brandId", "==", brandId).limit(10000).get();
    events = snap.docs.map((d) => d.data() as EmailEvent);
  } else {
    events = mem.filter((e) => e.brandId === brandId);
  }
  const c = { sent: 0, open: 0, click: 0, bounce: 0, complaint: 0, unsubscribe: 0 };
  const machine = { open: 0, click: 0 };
  // Unique-per-address for opens/clicks (a contact opening twice is one opener).
  const seen = new Set<string>();
  // …AND FOR SENDS, which is the half that was missing. A rate is only a rate
  // when both sides count the same kind of thing: people.
  const sentTo = new Set<string>();
  for (const e of events) {
    if (e.type === "sent") sentTo.add(e.email);
    if (e.type === "open" || e.type === "click") {
      const k = `${e.type}:${e.email}`;
      if (seen.has(k)) continue;
      seen.add(k);
      // A security scanner fetching every link in the message is not a reader.
      // Counted separately rather than discarded: it is evidence of delivery.
      if (e.meta?.machine === "true") { machine[e.type]++; continue; }
    }
    if (e.type in c) c[e.type as keyof typeof c]++;
  }
  const sentUnique = sentTo.size;

  // MORE OPENERS THAN RECIPIENTS IS IMPOSSIBLE. When it happens, events have
  // been lost — evicted by the memory cap, or dropped while persistence was
  // down — and the only honest rate is no rate at all.
  const impossible = c.open > sentUnique || c.click > sentUnique;
  const rate = (n: number) => (sentUnique && !impossible ? Math.round((n / sentUnique) * 1000) / 10 : null);
  const ratesNote = !sentUnique
    ? "No delivered sends are recorded for this brand yet, so there is nothing to compute a rate against."
    : impossible
      ? `Rates withheld: ${Math.max(c.open, c.click)} people opened or clicked but only ${sentUnique} recorded sends exist, which cannot happen. Delivery events have been lost — most often while persistence was unavailable — so any percentage here would be invented. The COUNTS below are still real.`
      : `${c.open} of ${sentUnique} recipients opened. Counted once per person, not once per pixel load.`;

  return { ...c, machineOpen: machine.open, machineClick: machine.click, sentUnique, openRate: rate(c.open), clickRate: rate(c.click), ratesNote };
}

function nowISO(): string {
  return new Date().toISOString();
}

// The public base the pixel/link endpoints resolve to. Point MW_TRACK_URL at the
// branded tracking domain (the `email.<domain>` CNAME → the app) or leave it to
// the production URL.
//
// THE FALLBACK WAS THE APEX, AND THE APP SERVES `www`.
//
// With `NEXT_PUBLIC_PRODUCTION_URL` unset this returned `https://marketwaros.com`
// while `siteOrigin()` — robots.txt, the sitemap, every JSON-LD block and now the
// page metadata — returns `https://www.marketwaros.com`. Two canonical hosts in
// one app, for the third time: it was already found behind the Stripe webhook and
// behind the Open Graph tags.
//
// Here it is worse than untidy, because these are not links a person retypes:
//
//   • the OPEN PIXEL is fetched by a mail client, and a redirect on an image is
//     silently dropped by several of them — so opens simply never arrive;
//   • the CLICK links carry the recipient to their destination through us;
//   • the UNSUBSCRIBE link and the RFC 8058 `List-Unsubscribe` header point here
//     too. An unsubscribe that does not resolve is not an inconvenience, it is a
//     compliance failure under PECR and the Gmail bulk-sender rules, and the
//     complaint rate it produces is what closes a sending domain.
//
// So the fallback is now `siteOrigin()` — the one place this app decides what
// host it is — instead of a second literal that can drift from it. `MW_TRACK_URL`
// still wins, because a branded tracking domain per brand is the better answer
// and `trackingHostFor` supplies it.
export function trackingBase(): string {
  return (process.env.MW_TRACK_URL || siteOrigin()).replace(/\/$/, "");
}

// The one-click unsubscribe URL for a recipient (used both as an in-body link and
// as the RFC 8058 List-Unsubscribe header).
/**
 * The tracking host for ONE brand.
 *
 * This used to be per-deployment, and that was a platform defect rather than a
 * customer task. Mail went out from veryxjnn.com with every link inside it
 * pointing at marketwaros.com — a From domain and a link domain that do not
 * match, which filters notice, and worse: every customer's link reputation
 * pooled onto one hostname, so one brand's spam run poisoned the click domain
 * for all of them.
 *
 * Falls back to the platform host when the brand has not published its CNAME.
 * Never a broken link — an unverified brand keeps working, it simply shares the
 * pool until it does the ten minutes of DNS.
 */
export async function trackingBaseFor(brandId: string): Promise<string> {
  try {
    const { trackingHostFor } = await import("@/backend/sending-domains");
    const host = await trackingHostFor(brandId);
    if (host) return `https://${host}`;
  } catch { /* fall through to the shared host */ }
  return trackingBase();
}

/**
 * `base` is passed in, not looked up here: a send resolves the brand's tracking
 * host ONCE and reuses it for every recipient. Looking it up per address would
 * be one datastore read per message.
 */
export function unsubscribeUrl(brandId: string, email: string, campaign = "", base = trackingBase()): string {
  return `${base}/api/track/unsubscribe?t=${signToken(brandId, email, campaign)}`;
}

// --- THE CLICK DESTINATION IS PART OF WHAT IS SIGNED ----------------------
//
// The tracking token authenticates the RECIPIENT. It said nothing at all about
// where the click goes, and the redirector took its destination from a separate
// `u=` query parameter that nothing covered. So
// `https://<our sending domain>/api/track/click?u=https://evil.example/login`
// was a redirect through our own authenticated domain to anywhere on the
// internet — the exact primitive a phishing page wants, borrowing the domain
// reputation that the whole sending stack exists to build. Worse, the old route
// redirected even when the token was missing or forged ("so the link works"),
// which made it usable by someone who had never received a message from us.
//
// One HMAC over (token, destination) fixes the class rather than the instance: a
// destination that was not in the message cannot be signed, and a signature
// lifted from one link does not transfer to another URL or another recipient.
/** Signature binding one destination to one recipient's token. */
export function signClickTarget(token: string, url: string): string {
  const key = SECRET();
  if (!key || !token || !url) return "";
  // NUL-separated so (token="a", url="b") and (token="ab", url="") cannot
  // produce the same signed string — neither value can contain a NUL.
  return createHmac("sha256", key).update(`click\u0000${token}\u0000${url}`).digest("base64url").slice(0, 27);
}

/** Constant-time check of that signature. False whenever there is no key. */
export function clickTargetSigned(token: string, url: string, sig: string): boolean {
  const expected = signClickTarget(token, url);
  if (!expected || !sig) return false;
  try {
    const a = Buffer.from(sig), b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch { return false; }
}

// Rewrite an outgoing HTML body to enable open + click tracking for ONE recipient:
//  • append a 1x1 open-pixel just before </body> (or at the end),
//  • wrap every http(s) link through the click redirector (preserving the target),
//  • append a one-click unsubscribe link (RFC-friendly, honours the ledger).
// Deterministic and safe: only rewrites href targets, never touches text.
export function injectTracking(html: string, brandId: string, email: string, campaign = "", base = trackingBase()): string {
  const token = signToken(brandId, email, campaign);
  const pixel = `<img src="${base}/api/track/open?t=${token}" width="1" height="1" alt="" style="display:none" />`;
  const unsub = `<div style="margin-top:24px;font-size:12px;color:#94a3b8">If you'd rather not receive these, <a href="${base}/api/track/unsubscribe?t=${token}" style="color:#94a3b8">unsubscribe</a>.</div>`;

  // Wrap links: href="http(s)://…" → the click redirector.
  const wrapped = html.replace(/href\s*=\s*"(https?:\/\/[^"]+)"/gi, (_m, url: string) => {
    // Don't double-wrap our own tracking links.
    if (url.includes("/api/track/")) return `href="${url}"`;
    return `href="${base}/api/track/click?t=${token}&u=${encodeURIComponent(url)}&s=${signClickTarget(token, url)}"`;
  });

  const tail = pixel + unsub;
  return /<\/body>/i.test(wrapped) ? wrapped.replace(/<\/body>/i, `${tail}</body>`) : wrapped + tail;
}
