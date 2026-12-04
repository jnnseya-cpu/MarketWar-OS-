// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// M-34 AI Transactional Email Engine — the sending facade.
//
// Deliverability doctrine (docs/ai-os/11-email-engine.md): inbox placement
// is EARNED — domain authentication (SPF/DKIM/DMARC), warmed sending
// reputation, consent-checked recipients and a clean list. Bounces are
// prevented, not tolerated: every address passes the hygiene pipeline
// below BEFORE a send is attempted, and any hard failure lands on the
// suppression ledger so the platform never sends to it again.
//
// WE ARE THE SENDING SERVICE. Mail leaves on our OWN authenticated relay —
// `MW_SENDING_POOL`, or `SMTP_HOST`/`SMTP_USER`/`SMTP_PASS` on our own domain,
// with per-brand DKIM keys (sending-domains.ts) and the node in
// `infra/sending-node/`. No outside email provider is named, offered or
// recommended anywhere in this platform; see the sending law in CLAUDE.md.
// With no pool configured sendEmail() returns a simulated demo receipt and
// nothing leaves the machine.
//
// SMTP is spoken over the wire with Node's own tls module — no third-party
// dependency — supporting both implicit TLS (port 465) and STARTTLS (ports
// 587/25) with AUTH LOGIN. Two legacy HTTP branches remain at the bottom of
// this file behind env keys that are unset and must stay unset; they are the
// only reason a vendor name appears in this file at all.

import { dkimSignature } from "@/backend/dkim";
import { textPartFrom } from "@/shared/html-text";
import { composeBody, encodeAddressHeader, encodeHeaderWord, messageShape } from "@/shared/message-shape";

// Small stable hash for Message-ID uniqueness (no crypto needed here).
function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h;
}

import { getPool, pickNode, poolConfigured, recordNodeSend, type SendingNode } from "@/backend/sending-pool";

/**
 * The visible From, READ ON DEMAND.
 *
 * `FROM_DEFAULT` was frozen at import like the SMTP constants above it, and the
 * comment there already explains why that is wrong — it turns "I set the
 * variable and it still uses the old value" into an unanswerable question. This
 * one was missed when the others were fixed, and it had a second cost: the email
 * health check reads `process.env.EMAIL_FROM` live, so the address it probed and
 * the address the sender actually used could disagree without either being
 * visibly wrong. The constant is kept because other modules import it.
 */
export function fromDefault(): string {
  return process.env.EMAIL_FROM || "MarketWar OS <os@notifications.marketwaros.com>";
}
/** Snapshot at import. Prefer `fromDefault()`. */
const FROM_DEFAULT = process.env.EMAIL_FROM || "MarketWar OS <os@notifications.marketwaros.com>";
void FROM_DEFAULT;
/**
 * Return-Path for bounces — CONFIGURED, or empty.
 *
 * This defaulted to `bounce@marketwaros.com`, which nobody had ever created. So
 * every message left with a Return-Path pointing at a mailbox that does not
 * exist, and when the relay dropped it the bounce had nowhere to go: the
 * delivery failure destroyed its own evidence, which is why "email never been
 * delivered, ever" survived a month of green health checks.
 *
 * Empty now unless somebody states one. `resolveSender` falls back to the
 * AUTHENTICATED ACCOUNT, which exists by definition — the relay just accepted
 * its password. Nothing is lost: set MW_BOUNCE_ADDRESS and the old behaviour
 * returns, with the difference that the address is then real.
 *
 * READ ON DEMAND, like every other decision in this file. The constant below is
 * frozen at import and kept only because other modules import it; a value that
 * cannot change after boot turns "I set the variable and nothing changed" into
 * an unanswerable question, which is the exact fault this file has already been
 * fixed for twice.
 */
export function bounceReturnPath(): string {
  return (process.env.MW_BOUNCE_ADDRESS || "").trim();
}
/** Snapshot at import. Prefer `bounceReturnPath()`. */
export const BOUNCE_RETURN_PATH = (process.env.MW_BOUNCE_ADDRESS || "").trim();
import { bounceAddressFor, bounceHostConfigured } from "@/backend/reply-routing";
import { resolveSender } from "@/shared/sender-identity";
import { haltFor } from "@/backend/emergency-stop";
import { recordAttempt } from "@/backend/send-ledger";
import { decodedBytes, sizeVerdict, wireBytesOf } from "@/shared/attachment-limits";

// SMTP is now served by the sending-node POOL (src/backend/sending-pool.ts). With
// no pool configured it falls back to the single SMTP_* node — identical to the
// original single-node behaviour, no extra infrastructure. Adding nodes is a
// config change (MW_SENDING_POOL), not a code change.
// READ THESE ON DEMAND, NOT OFF THE CONSTANTS BELOW.
//
// The constants are frozen at import. The comment here used to claim they were
// evaluated on demand, which was simply false, and it turned "I set the variable
// and sending is still dark" into an unanswerable question. They are kept
// because other modules import them and nothing delivered gets removed — but
// every decision inside this file now calls the FUNCTIONS.
export function emailIsConfigured(): boolean {
  return poolConfigured();
}
/** Snapshot at import. Prefer `poolConfigured()`. */
export const smtpConfigured = poolConfigured();
/** Snapshot at import. Prefer `emailIsConfigured()`. */
export const emailConfigured = smtpConfigured;

/**
 * The active sending path, asked NOW. Status surfaces must use this rather than
 * the constant below, or they answer with whatever was true at import.
 */
export function activeEmailProvider(): "smtp" | "demo" {
  return poolConfigured() ? "smtp" : "demo";
}

/** Snapshot at import. Prefer `activeEmailProvider()`. */
export const emailProvider: "smtp" | "demo" = poolConfigured() ? "smtp" : "demo";

// ---------------------------------------------------------------------------
// 1. Address hygiene pipeline (the "filter" stage — runs before every send)
// ---------------------------------------------------------------------------

// THE CLASSIFICATION LIVES IN ONE PLACE NOW — `shared/mailbox-class.ts`.
//
// WHAT WAS WRONG HERE, and it was the single most expensive line in the file.
// This module held its own ROLE_LOCALPARTS containing `info`, `sales`,
// `contact`, `office`, `support`, `billing`, `help` and `marketing`, and marked
// every one of them UNSENDABLE — "role address — excluded from marketing sends
// by default".
//
// For a platform that sells B2B outreach to trades and suppliers, those are THE
// addresses. They are what a plumber publishes on their own contact page, and
// very often the only address that exists. Meanwhile `backend/lead-harvest.ts`
// held a SECOND list and called the same mailboxes the lowest-risk, most lawful
// contact a business has, and the hunter's readiness model scored them 75/100.
// So the platform found a business's front door, told the customer it was the
// best address on the page, and then refused to mail it.
//
// The two lists did not even agree: `hello@` and `enquiries@` sent, `info@` and
// `sales@` did not, because of which hand-written list a word had landed in.
//
// The refusal is now narrow and has a reason: an ABUSE-DESK mailbox
// (`abuse@`, `postmaster@`) or a SEND-ONLY one (`noreply@`, `mailer-daemon@`).
// Mail to the first reports you as a spammer to the one person who can act on
// it; mail to the second is a bounce by construction. Everything else is a
// business mailbox and is mailed.
import {
  DISPOSABLE_MAILBOX_DOMAINS, isSystemMailbox, isBusinessMailbox,
} from "@/shared/mailbox-class";

const EMAIL_RE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

export type EmailVerdict = {
  email: string;
  valid: boolean;
  sendable: boolean;
  checks: {
    syntax: boolean;
    disposable: boolean;
    /**
     * TRUE ONLY FOR A MAILBOX THAT MUST NEVER RECEIVE MARKETING MAIL — an abuse
     * desk or a send-only address. The key keeps its name because `list-health`
     * and the dashboard are shaped around it, but its MEANING changed: it used
     * to be true for `info@` and `sales@`, which is why they were never mailed.
     */
    role: boolean;
    suppressed: boolean;
  };
  /**
   * A shared business mailbox (`info@`, `sales@`, `office@`). SENDABLE — this is
   * here so copy can avoid opening with a first name nobody owns, and so a
   * surface can count the business front doors in a list. It is never a reason
   * to refuse.
   */
  businessMailbox: boolean;
  reason: string | null;
};

// HARD FAILURES ONLY — AND THAT WORD IS THE WHOLE FIX.
//
// THE DEFECT. This set held bounces, complaints AND unsubscribes, with no brand
// key, while the durable ledger (`email_suppressions`) keys every row by
// `brandId`. `validateAddress` consults this one for every tenant, so on a warm
// process ONE TENANT'S UNSUBSCRIBE MADE THAT ADDRESS UNSENDABLE FOR EVERY OTHER
// TENANT. A person leaving AxionOS's list silently stopped VeryX mailing their
// own customer, and the new List Health panel reported it as VeryX's own
// suppression. Somebody unsubscribing from MarketWar's newsletter did the same
// to every customer's campaigns.
//
// IT OVER-SUPPRESSED, WHICH IS WHY IT SURVIVED. Nobody got mail they had opted
// out of, so nothing ever looked broken — it just quietly shrank other people's
// lists. Found by the module harness failing on a second run in one process.
//
// TWO DIFFERENT FACTS WERE SHARING ONE SET:
//
//   • A HARD BOUNCE or a SPAM COMPLAINT is a property of the ADDRESS and of the
//     shared sending pool. The mailbox is dead, or its owner is hostile to mail
//     arriving from our IPs — and every tenant sends through those same IPs, so
//     a complaint earned by one is charged to all. Global is CORRECT here.
//   • AN UNSUBSCRIBE is a property of a RELATIONSHIP. "Stop sending me your
//     plumbing offers" says nothing about a different business the same person
//     may have genuinely subscribed to. Per-tenant, which the durable row
//     already was.
//
// So this set now holds the first kind and never the second. Unsubscribes live
// where they always durably lived: `email_suppressions`, keyed by brand, applied
// by the campaign send, the preview and list health — all three of which already
// load it separately, which is why removing unsubscribes from here cannot let a
// campaign reach somebody who opted out.
//
// AND THE "ONE ANSWER" THIS PROMISED WAS NEVER DELIVERED ANYWAY. It is in
// memory, so it dies with the process — and this platform runs on serverless
// instances that come and go constantly. An unsubscribe recorded here was gone
// by the next cold start. The protection was illusory; the cross-tenant damage
// was real, and it was the only thing the set reliably did.
const hardFailureLedger = new Set<string>();

/**
 * Never mail this address again, for ANY tenant.
 *
 * FOR HARD BOUNCES AND SPAM COMPLAINTS ONLY. Do not call this for an
 * unsubscribe — write a per-brand row with `addSuppression(brandId, …)`
 * instead. Passing an unsubscribe through here is the defect described above.
 */
export function suppress(email: string): void {
  hardFailureLedger.add(email.trim().toLowerCase());
}

export function validateAddress(raw: string): EmailVerdict {
  const email = raw.trim().toLowerCase();
  const syntax = EMAIL_RE.test(email);
  const domain = syntax ? email.split("@")[1] : "";
  const disposable = DISPOSABLE_MAILBOX_DOMAINS.has(domain);
  // NOT "is this a role address". See the note at the top of the file: the only
  // mailboxes refused here are the ones where arriving marketing mail harms the
  // sender. `info@` and `sales@` are business front doors and are mailed.
  const role = syntax && isSystemMailbox(email);
  const businessMailbox = syntax && isBusinessMailbox(email);
  const suppressed = hardFailureLedger.has(email);

  let reason: string | null = null;
  if (!syntax) reason = "invalid syntax — would hard-bounce";
  else if (disposable) reason = "disposable domain — bounce/spam-trap risk";
  else if (suppressed) reason = "hard-bounced or marked as spam — never re-sent from any brand";
  else if (role) reason = "abuse-desk or send-only mailbox — marketing mail here is reported as spam or bounces";

  return {
    email,
    valid: syntax && !disposable,
    sendable: syntax && !disposable && !suppressed && !role,
    checks: { syntax, disposable, role, suppressed },
    businessMailbox,
    reason,
  };
}

export function filterList(rawList: string[]): {
  sendable: EmailVerdict[];
  filtered: EmailVerdict[];
} {
  const verdicts = rawList.map(validateAddress);
  return {
    sendable: verdicts.filter((v) => v.sendable),
    filtered: verdicts.filter((v) => !v.sendable),
  };
}

// ---------------------------------------------------------------------------
// 1a. Minimal SMTP client (Node tls/net — no third-party dependency)
// ---------------------------------------------------------------------------
// Speaks just enough SMTP to deliver one HTML message: greeting → EHLO →
// (STARTTLS →) AUTH LOGIN → MAIL FROM → RCPT TO → DATA. Implicit TLS on 465,
// STARTTLS upgrade on 587/25. Returns the accepted queue id from the final
// 250 response, or throws so the facade can fall through to the HTTP pool.

function angleAddr(addr: string): string {
  const m = addr.match(/<([^>]+)>/);
  return m ? m[1] : addr.trim();
}


// ---------------------------------------------------------------------------
// Attachments — documents/images sent with a campaign or one-off email.
// Built as MIME multipart/mixed: the HTML body becomes the first part and each
// attachment follows base64-encoded. DKIM must sign THIS body (not the bare
// HTML) or the signature fails and the mail lands in spam.
// ---------------------------------------------------------------------------
export type EmailAttachment = {
  filename: string;
  contentBase64: string;   // raw base64 (no data: prefix)
  contentType?: string;    // defaults from the extension
};

export const MAX_ATTACHMENTS = 10;

/**
 * THE OLD CAP, KEPT BECAUSE OTHER MODULES IMPORT IT — and it was wrong.
 *
 * The comment here said "keep the ENCODED total under 20MB" and the code
 * underneath measured the DECODED total, so the real ceiling was ~26MB on the
 * wire. Measured: a 19MB PDF was accepted as "19MB, inside the 20MB limit" and
 * went out at 26.00MB, over the ~25MB figure this very comment cited. A bulk
 * campaign with a brochure attached was therefore reported as sent and refused
 * by the receiver — "it says it sent and nothing arrived", for attachments.
 *
 * The check now measures the composed message (`shared/attachment-limits.ts`).
 * This constant stays for the modules that read it, and it is no longer what
 * decides anything.
 */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const EXT_TYPES: Record<string, string> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", csv: "text/csv",
  txt: "text/plain", doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
};

// Executables are refused outright — sending them destroys sender reputation and
// is the fastest route to a blocklist.
const BLOCKED_EXT = /\.(exe|bat|cmd|com|scr|pif|msi|jar|js|vbs|ps1|sh|dll|apk)$/i;

function safeFilename(name: string): string {
  return (name || "attachment").replace(/[\r\n"\\]/g, "").replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "attachment";
}

/**
 * Is this set of attachments sendable?
 *
 * `opts` is optional and backwards compatible: given the body, the measurement
 * is of the EXACT message that will go on the wire, HTML and all. Without it,
 * the attachments alone are measured — still the wire figure, and still far
 * closer than the decoded sum this used to compare.
 *
 * `wireBytes` is returned alongside `total` (the file size) because every
 * message that reports a size to a person must report both. Telling somebody
 * "19MB, inside the limit" while putting 26MB on the wire is how they come to
 * distrust their own platform, and they would be right to.
 */
export function validateAttachments(
  list: EmailAttachment[] | undefined,
  opts?: { html?: string; text?: string; recipientsByProvider?: Readonly<Record<string, number>> },
): { ok: boolean; error?: string; total: number; wireBytes: number; warning?: string; refusedShare: number } {
  const items = list ?? [];
  if (items.length > MAX_ATTACHMENTS) {
    return { ok: false, error: `Too many attachments (max ${MAX_ATTACHMENTS}).`, total: 0, wireBytes: 0, refusedShare: 0 };
  }

  let total = 0;
  for (const a of items) {
    if (!a?.contentBase64) return { ok: false, error: `Attachment "${a?.filename || "?"}" has no content.`, total, wireBytes: 0, refusedShare: 0 };
    if (BLOCKED_EXT.test(a.filename || "")) return { ok: false, error: `"${a.filename}" is an executable type and cannot be emailed.`, total, wireBytes: 0, refusedShare: 0 };
    total += decodedBytes(a.contentBase64);
  }

  // MEASURED, NOT ESTIMATED — and measured with the encoder the wire itself
  // uses, so this cannot be measuring a different message than the one sent.
  const wireBytes = items.length
    ? wireBytesOf({ html: opts?.html ?? "", text: opts?.text ?? "", attachments: items, encodeAttachment: attachmentPart })
    : 0;
  const verdict = sizeVerdict({ wireBytes, fileBytes: total, ...(opts?.recipientsByProvider ? { recipientsByProvider: opts.recipientsByProvider } : {}) });

  if (!verdict.ok) return { ok: false, error: verdict.note, total, wireBytes, refusedShare: verdict.refusedShare };
  return {
    ok: true, total, wireBytes, refusedShare: verdict.refusedShare,
    ...(verdict.level === "warn" ? { warning: verdict.note } : {}),
  };
}

// ONE attachment part. The filename rules and the extension→type table are this
// module's; the composition around them is in `shared/message-shape` so the
// preview screen and the wire cannot disagree about the shape of a message.
function attachmentPart(a: EmailAttachment): string[] {
  const name = safeFilename(a.filename);
  const ext = name.split(".").pop()?.toLowerCase() || "";
  const ctype = a.contentType || EXT_TYPES[ext] || "application/octet-stream";
  return [
    `Content-Type: ${ctype}; name="${name}"`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${name}"`,
    "",
    // RFC 2045: base64 lines must not exceed 76 chars.
    (a.contentBase64.replace(/\s+/g, "").match(/.{1,76}/g) || []).join("\r\n"),
  ];
}

// ---------------------------------------------------------------------------
// Message construction — one definition, used by the single send and the batch.
// The header map is what DKIM signs, so it must match the emitted headers
// exactly; building it in two places is how a signature silently stops matching.
// ---------------------------------------------------------------------------
export type SmtpExtra = {
  replyTo?: string; listUnsubscribe?: string; bounceReturnPath?: string;
  /** RFC 5322 Sender: — the account that submitted, when it is not the From. */
  senderHeader?: string;
  attachments?: EmailAttachment[]; dkim?: { domain: string; selector: string; privateKeyPem: string };
  // ---- what KIND of message this is, which decides its shape ---------------
  //
  // These reached the mailer and stopped there. `transactional` was already
  // being passed to `sendEmail` by nine call sites and used for exactly one
  // thing — exempting a message from the emergency stop — while the header
  // block three functions away, which is the only place it could affect where
  // the message lands, never saw it. A value computed on one side of a boundary
  // and never carried across: the defect this repository makes most often.
  /** True for one-to-one mail: no unsubscribe header, no list headers. */
  transactional?: boolean;
  /** Scopes List-ID and Feedback-ID so a receiver can judge one list, not the domain. */
  brandId?: string;
  campaign?: string;
  /** Message-ID of the message this answers, so the reply threads. */
  inReplyTo?: string;
  /** RFC 3834: a machine wrote this without a person asking. */
  autoReply?: boolean;
  /**
   * Overrides the derived plain-text alternative. Only for a message that
   * already has a better hand-written text version than the HTML can yield.
   */
  text?: string;
  /**
   * The Message-ID to put on the wire, minted by the caller.
   *
   * IT USED TO BE MINTED HERE AND DISCARDED. Every message carried one and
   * nothing wrote it down, so when a delivery notice or a feedback report came
   * back quoting it there was nothing to join it to — the only join available
   * was the recipient's address, which cannot tell two campaigns to the same
   * person apart. A value that exists on one side of a boundary and never
   * crosses it, which is this repository's recurring defect in its purest form.
   *
   * Absent, one is minted below exactly as before, so every existing caller is
   * unchanged.
   */
  messageId?: string;
};

/**
 * The Message-ID for one message — deterministic, given the clock.
 *
 * Exported and taking an explicit `now` so the CALLER can mint it, record it in
 * the ledger, and hand the same value to the wire. Minting it inside the
 * builder means only the wire ever knows it.
 */
export function messageIdFor(to: string, subject: string, fromDomain: string, now = Date.now()): string {
  const domain = fromDomain || "marketwaros.com";
  return `<${now.toString(36)}.${Math.abs(hashStr(to + subject)).toString(36)}@${domain}>`;
}

/**
 * THE ONLY PLACE A MESSAGE IS BUILT.
 *
 * It used to be two: this, and a near-identical block inlined in `sendViaSmtp`.
 * The comment above them said building the header map twice is how a DKIM
 * signature silently stops matching — and it was right, so they are one now.
 * The single-send path passes `senderHeader` from its own reconciliation, which
 * was the only real difference between the two.
 */
function buildWireMessage(from: string, to: string, subject: string, html: string, extra?: SmtpExtra, hostHint = ""): string {
  const domainOfFrom = angleAddr(from).split("@")[1] || hostHint || "marketwaros.com";
  const messageId = extra?.messageId || messageIdFor(to, subject, domainOfFrom);

  // THE PLAIN-TEXT ALTERNATIVE, DERIVED HERE SO NO CALLER CAN FORGET IT.
  // Every message this platform sent was HTML and nothing else, which is one of
  // the oldest signals that a message is bulk rather than written by a person.
  // The text was already being produced for the preview screen and dropped at
  // the boundary; now it goes on the wire.
  const text = extra?.text ?? textPartFrom(html);
  const composed = composeBody(html, text, extra?.attachments ?? [], attachmentPart);

  const headers: Record<string, string> = {
    // RFC 2047 where it is needed and nowhere else — a pound sign in a subject
    // line was going out as a raw high byte, which a receiver may reject.
    From: encodeAddressHeader(from),
    To: encodeAddressHeader(to),
    Subject: encodeHeaderWord(subject),
    Date: new Date().toUTCString(),
    "Message-ID": messageId,
    "MIME-Version": "1.0",
    "Content-Type": composed.contentType,
  };
  // A multipart message declares its encoding per part, never at the top.
  if (!composed.contentType.startsWith("multipart/")) headers["Content-Transfer-Encoding"] = "8bit";

  if (extra?.replyTo) headers["Reply-To"] = encodeAddressHeader(extra.replyTo);
  // Declared, not implied — see sender-identity.ts for why a From/account
  // mismatch with no Sender: header reads as a forgery to the receiving side.
  if (extra?.senderHeader) headers["Sender"] = encodeAddressHeader(extra.senderHeader);

  // THE STREAM DECIDES THE REST. One-to-one mail gets no unsubscribe header and
  // no list headers, because carrying them is what files a personal message
  // under Promotions; bulk mail gets all of them, because not carrying them is
  // what files it under spam. See shared/message-shape.ts.
  const shape = messageShape({
    transactional: extra?.transactional,
    listUnsubscribe: extra?.listUnsubscribe,
    brandId: extra?.brandId,
    campaign: extra?.campaign,
    fromDomain: domainOfFrom,
    inReplyTo: extra?.inReplyTo,
    autoReply: extra?.autoReply,
  });
  for (const [k, v] of Object.entries(shape.headers)) headers[k] = v;

  // Dot-stuffing + bare-LF normalisation so the body cannot break the DATA
  // terminator or trip a strict MTA. DKIM signs the pre-stuffed body, which is
  // what the receiver sees after its own MTA un-stuffs it.
  const canonBody = composed.body.replace(/\r?\n/g, "\r\n").replace(/\r\n\./g, "\r\n..");
  let dkimHeader = "";
  if (extra?.dkim) {
    try { dkimHeader = dkimSignature(headers, composed.body, { ...extra.dkim }) + "\r\n"; }
    catch { dkimHeader = ""; /* never block a send on a signing hiccup */ }
  }
  const headerBlock = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n");
  return dkimHeader + headerBlock + "\r\n\r\n" + canonBody;
}

// Idle timeout: fires only when the server goes quiet, so it bounds a stuck
// session without capping how long a healthy batch may run.
const SESSION_IDLE_MS = 20_000;

export type SmtpBatchItem = { to: string; subject: string; html: string; extra?: SmtpExtra };
export type SmtpBatchResult = {
  to: string; ok: boolean; id?: string; error?: string;
  /**
   * TRUE when this address was never put on the wire at all, so it is safe to
   * retry through another provider.
   *
   * A failure BEFORE the first `MAIL FROM` — the connection refused, TLS
   * rejected, the password refused — delivered nothing to anybody, and every
   * recipient in the batch is untouched. A failure once a message is in flight
   * is a different thing entirely: the server may have accepted it just before
   * the socket died, and retrying would mail that person twice.
   *
   * Absent or false means "do not retry this elsewhere".
   */
  retryable?: boolean;
};

/**
 * Send MANY messages over ONE authenticated SMTP session.
 *
 * The single-send path opens a TCP connection, negotiates TLS and authenticates
 * for every individual email — roughly a second and a half of handshake per
 * message before a byte of content moves. On a 45-second budget that capped a
 * campaign at about 34 recipients per click, so a 250-a-day warm-up allowance
 * took eight presses to spend.
 *
 * SMTP is designed for exactly this: after a message is accepted, RSET clears
 * the transaction and the next MAIL FROM begins on the same authenticated
 * connection. It is also GENTLER on the provider than opening 250 connections —
 * most rate-limit connections per hour far more tightly than messages.
 *
 * A rejected RECIPIENT does not end the run: the failure is recorded, RSET is
 * issued, and the batch continues. Only a connection-level fault stops it, and
 * even then the results gathered so far are returned so the caller knows exactly
 * who was already sent to and nobody is mailed twice on the retry.
 */
export async function smtpSendMany(
  node: SendingNode,
  from: string,
  items: SmtpBatchItem[],
  opts: { deadline?: number } = {},
): Promise<SmtpBatchResult[]> {
  if (!items.length) return [];
  const net = await import("node:net");
  const tls = await import("node:tls");
  const SMTP_HOST = node.host, SMTP_PORT = node.port, SMTP_USER = node.user, SMTP_PASS = node.pass, SMTP_SECURE = node.secure;
  const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;

  return new Promise<SmtpBatchResult[]>((resolve) => {
    let socket: import("node:net").Socket | import("node:tls").TLSSocket;
    let buffer = "";
    let stage = 0;
    let upgraded = SMTP_SECURE;
    let settled = false;
    let i = 0;                       // index of the message in flight
    let message = "";                // its wire bytes
    // Has ANY message been put on the wire yet? Until the first MAIL FROM, a
    // failure is a session failure: nothing was delivered, so every recipient
    // can safely be retried on another provider. See SmtpBatchResult.retryable.
    let anyMessageStarted = false;
    const results: SmtpBatchResult[] = [];

    // Always RESOLVE, never reject: a half-finished batch still has to tell the
    // caller who received mail, or the retry sends to them again.
    const done = () => {
      if (settled) return;
      settled = true;
      try { socket.end(); } catch { /* already closed */ }
      resolve(results);
    };
    const abort = (err: Error) => {
      // Whatever was in flight never completed; everything after it is untried.
      //
      // AND SAY WHICH KIND OF FAILURE THIS WAS. If not one message ever reached
      // the wire — the connection refused, TLS rejected, the password refused —
      // then nothing was delivered to anybody and every one of these addresses
      // can safely be tried on another node. Without that distinction a refused
      // LOGIN marked the whole campaign as attempted-and-failed, so the next
      // node in our own pool was never reached and a deployment with working
      // capacity still sent nothing.
      const retryable = !anyMessageStarted;
      for (let k = results.length; k < items.length; k++) {
        results.push({ to: items[k].to, ok: false, error: err.message, ...(retryable ? { retryable: true } : {}) });
      }
      done();
    };

    const write = (line: string) => socket.write(line + "\r\n");

    const startNext = () => {
      if (i >= items.length) { stage = 99; write("QUIT"); return done(); }
      if (Date.now() >= deadline) {
        // Out of time. Stop cleanly WITHOUT marking the rest as failed — they
        // were never attempted, and the caller sends them on the next run.
        stage = 99; write("QUIT"); return done();
      }
      const item = items[i];
      // Same rule as the single send, from the same function. Two copies of this
      // decision is how the envelope a diagnostic tested stopped matching the
      // envelope a real message used.
      const identity = resolveSender({ from, authUser: SMTP_USER, bounce: item.extra?.bounceReturnPath });
      message = buildWireMessage(from, item.to, item.subject, item.html, { ...item.extra, senderHeader: identity.senderHeader }, SMTP_HOST);
      stage = 6;
      anyMessageStarted = true;
      write(`MAIL FROM:<${identity.envelopeFrom}>`);
    };

    const failCurrent = (line: string) => {
      results.push({ to: items[i].to, ok: false, error: line });
      i++;
      stage = 10;             // await the RSET reply, then start the next
      write("RSET");
    };

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (/^\d{3}-/.test(line)) continue;   // continuation line
        step(Number(line.slice(0, 3)), line);
      }
    };

    const startTls = () => {
      const secure = tls.connect({ socket: socket as import("node:net").Socket, servername: SMTP_HOST }, () => {
        upgraded = true;
        socket.removeAllListeners("data");
        socket = secure;
        socket.on("data", onData);
        // Re-arm every liveness handler on the NEW socket.
        //
        // They were attached to the plaintext socket before the upgrade, and
        // after reassignment nothing watched the TLS socket at all: a server
        // that dropped the connection mid-session left this promise pending
        // forever, with no timeout to rescue it. That is the shape of a request
        // that "just hangs" and returns nothing — reproduced deterministically
        // against a server that closes mid-batch.
        socket.setTimeout(SESSION_IDLE_MS, () => abort(new Error("SMTP timeout")));
        socket.on("error", (e) => abort(e));
        socket.on("end", () => abort(new Error("SMTP connection closed before completion")));
        socket.on("close", () => abort(new Error("SMTP connection closed")));
        write(`EHLO marketwaros.com`);
      });
      secure.on("error", (e) => abort(e));
    };

    const step = (code: number, line: string) => {
      const ok = code >= 200 && code < 400;
      switch (stage) {
        case 0:
          if (!ok) return abort(new Error(`SMTP greeting: ${line}`));
          stage = 1; write(`EHLO marketwaros.com`); break;
        case 1:
          if (!ok) return abort(new Error(`SMTP EHLO: ${line}`));
          if (!upgraded) { stage = 2; write("STARTTLS"); }
          else { stage = 3; write("AUTH LOGIN"); }
          break;
        case 2:
          if (!ok) return abort(new Error(`SMTP STARTTLS: ${line}`));
          stage = 1; startTls(); break;
        case 3:
          if (!ok) return abort(new Error(`SMTP AUTH: ${line}`));
          stage = 4; write(Buffer.from(SMTP_USER).toString("base64")); break;
        case 4:
          if (!ok) return abort(new Error(`SMTP AUTH user: ${line}`));
          stage = 5; write(Buffer.from(SMTP_PASS).toString("base64")); break;
        case 5:
          if (!ok) return abort(new Error(`SMTP AUTH failed: ${line}`));
          startNext(); break;                       // authenticated once, for all of them
        case 6:
          if (!ok) return failCurrent(`MAIL FROM: ${line}`);
          stage = 7; write(`RCPT TO:<${angleAddr(items[i].to)}>`); break;
        case 7:
          // A refused recipient is THIS recipient's problem, not the batch's.
          if (!ok) return failCurrent(`RCPT TO: ${line}`);
          stage = 8; write("DATA"); break;
        case 8:
          if (code !== 354) return failCurrent(`DATA: ${line}`);
          stage = 9; socket.write(message + "\r\n.\r\n"); break;
        case 9:
          if (!ok) return failCurrent(`send: ${line}`);
          results.push({ to: items[i].to, ok: true, id: (line.match(/queued as (\S+)/i) || [])[1] || "accepted" });
          i++;
          stage = 10; write("RSET"); break;
        case 10:
          // RSET's reply — whatever it says, move on to the next message.
          startNext(); break;
        case 99:
          break;                                    // QUIT reply; already resolved
      }
    };

    const connectOpts = { host: SMTP_HOST, port: SMTP_PORT };
    socket = SMTP_SECURE ? tls.connect({ ...connectOpts, servername: SMTP_HOST }) : net.connect(connectOpts);
    // Idle timeout: fires only when the server goes quiet, so it bounds a stuck
    // session without capping how long a healthy batch may run.
    socket.setTimeout(SESSION_IDLE_MS, () => abort(new Error("SMTP timeout")));
    socket.on("data", onData);
    socket.on("error", (e) => abort(e));
    socket.on("end", () => abort(new Error("SMTP connection closed before completion")));
    socket.on("close", () => abort(new Error("SMTP connection closed")));
  });
}

async function sendViaSmtp(
  node: SendingNode,
  from: string,
  to: string,
  subject: string,
  html: string,
  // The SAME extra the batch path takes, rather than a hand-copied subset of it.
  // The subset was how `transactional` reached the mailer and stopped: it was
  // simply not in this type, so no caller could pass it through to the headers.
  extra?: SmtpExtra,
): Promise<string> {
  const net = await import("node:net");
  const tls = await import("node:tls");
  const SMTP_HOST = node.host, SMTP_PORT = node.port, SMTP_USER = node.user, SMTP_PASS = node.pass, SMTP_SECURE = node.secure;

  return new Promise<string>((resolve, reject) => {
    let socket: import("node:net").Socket | import("node:tls").TLSSocket;
    let buffer = "";
    let stage = 0;
    let upgraded = SMTP_SECURE;
    let settled = false;
    // ONE rule for all three addresses — see shared/sender-identity.ts. With a
    // configured bounce address the envelope is that; otherwise it is the
    // AUTHENTICATED ACCOUNT, which exists by definition, instead of an invented
    // `bounce@` whose undeliverable failures are why nothing could be traced.
    const identity = resolveSender({ from, authUser: SMTP_USER, bounce: extra?.bounceReturnPath });
    const envelopeFrom = identity.envelopeFrom;
    const envelopeTo = angleAddr(to);
    /** Set when the relay refused the return-path and the From was used instead. */
    let returnPathDowngraded = "";

    const finish = (err: Error | null, id?: string) => {
      if (settled) return;
      settled = true;
      try { socket.end(); } catch { /* already closed */ }
      if (err) { reject(err); return; }
      // The downgrade is logged rather than swallowed: a deployment whose every
      // message loses bounce attribution should be visible, not silent.
      if (returnPathDowngraded) console.warn(`[email] ${returnPathDowngraded}`);
      resolve(id || "accepted");
    };

    const write = (line: string) => socket.write(line + "\r\n");

    // ONE BUILDER, NOT A SECOND COPY OF IT.
    //
    // This was a near-identical duplicate of `buildWireMessage`, sitting under a
    // comment warning that building the header map twice is how a DKIM
    // signature silently stops matching. It was right. The only real difference
    // was the Sender: header, which this path takes from its own three-address
    // reconciliation rather than from the caller, so that is passed in.
    const message = buildWireMessage(from, to, subject, html, { ...extra, senderHeader: identity.senderHeader }, SMTP_HOST);

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      // Process complete response lines (last line of a reply has "code " form).
      let idx;
      while ((idx = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (/^\d{3}-/.test(line)) continue; // continuation line
        const code = Number(line.slice(0, 3));
        step(code, line);
      }
    };

    const startTls = () => {
      const secure = tls.connect({ socket: socket as import("node:net").Socket, servername: SMTP_HOST }, () => {
        upgraded = true;
        socket.removeAllListeners("data");
        socket = secure;
        socket.on("data", onData);
        // Re-arm on the new socket — see the note in smtpSendMany. Without this
        // the timeout stayed on the discarded plaintext socket and a connection
        // that died after the upgrade never settled.
        socket.setTimeout(15000, () => finish(new Error("SMTP timeout")));
        socket.on("error", (e) => finish(e));
        socket.on("end", () => finish(new Error("SMTP connection closed before completion")));
        socket.on("close", () => finish(new Error("SMTP connection closed")));
        write(`EHLO marketwaros.com`);
      });
      secure.on("error", (e) => finish(e));
    };

    const step = (code: number, line: string) => {
      // 2xx/3xx advance; anything else is a hard failure.
      const ok = code >= 200 && code < 400;
      switch (stage) {
        case 0: // server greeting
          if (!ok) return finish(new Error(`SMTP greeting: ${line}`));
          stage = 1;
          write(`EHLO marketwaros.com`);
          break;
        case 1: // EHLO response
          if (!ok) return finish(new Error(`SMTP EHLO: ${line}`));
          if (!upgraded) { stage = 2; write("STARTTLS"); }
          else { stage = 3; write("AUTH LOGIN"); }
          break;
        case 2: // STARTTLS accepted → upgrade the socket; new EHLO restarts at stage 1
          if (!ok) return finish(new Error(`SMTP STARTTLS: ${line}`));
          stage = 1;
          startTls();
          break;
        case 3: // AUTH LOGIN → send base64 username
          if (!ok) return finish(new Error(`SMTP AUTH: ${line}`));
          stage = 4;
          write(Buffer.from(SMTP_USER).toString("base64"));
          break;
        case 4: // username accepted → send base64 password
          if (!ok) return finish(new Error(`SMTP AUTH user: ${line}`));
          stage = 5;
          write(Buffer.from(SMTP_PASS).toString("base64"));
          break;
        case 5: // authenticated → MAIL FROM
          if (!ok) return finish(new Error(`SMTP AUTH failed: ${line}`));
          stage = 6;
          write(`MAIL FROM:<${envelopeFrom}>`);
          break;
        case 6:
          // A REFUSED RETURN-PATH MUST NOT KILL THE MESSAGE.
          //
          // The envelope sender is now the authenticated account unless a real
          // bounce address was configured, so this branch should be unreachable
          // on a healthy relay — an account cannot refuse to be its own sender.
          // It stays because a configured MW_BOUNCE_ADDRESS can still be wrong,
          // and because many relays — Hostinger among them — accept only a MAIL
          // FROM that is the authenticated mailbox or a real alias.
          //
          // Bounce attribution is worth having. It is not worth more than the
          // message. So a rejected return-path retries ONCE as the visible From
          // and reports the downgrade rather than losing the mail.
          if (!ok) {
            if (!returnPathDowngraded && envelopeFrom !== angleAddr(from)) {
              returnPathDowngraded = `the relay refused the return-path <${envelopeFrom}> (${line.trim()}), so this was sent as <${angleAddr(from)}> and its bounces will not be attributable`;
              stage = 6;
              write(`MAIL FROM:<${angleAddr(from)}>`);
              break;
            }
            return finish(new Error(`SMTP MAIL FROM: ${line}`));
          }
          stage = 7;
          write(`RCPT TO:<${envelopeTo}>`);
          break;
        case 7:
          if (!ok) return finish(new Error(`SMTP RCPT TO: ${line}`));
          stage = 8;
          write("DATA");
          break;
        case 8: // 354 go-ahead → send body + terminator
          if (code !== 354) return finish(new Error(`SMTP DATA: ${line}`));
          stage = 9;
          socket.write(message + "\r\n.\r\n");
          break;
        case 9: // final 250 → queued
          if (!ok) return finish(new Error(`SMTP send: ${line}`));
          finish(null, (line.match(/queued as (\S+)/i) || [])[1] || "accepted");
          break;
      }
    };

    const connectOpts = { host: SMTP_HOST, port: SMTP_PORT };
    if (SMTP_SECURE) {
      socket = tls.connect({ ...connectOpts, servername: SMTP_HOST });
    } else {
      socket = net.connect(connectOpts);
    }
    socket.setTimeout(15000, () => finish(new Error("SMTP timeout")));
    socket.on("data", onData);
    socket.on("error", (e) => finish(e));
    socket.on("end", () => finish(new Error("SMTP connection closed before completion")));
  });
}

// ---------------------------------------------------------------------------
// 2. Sending facade (our own node pool — one node per authenticated domain)
// ---------------------------------------------------------------------------

export type SendResult = {
  /**
   * A PROVIDER ACCEPTED THIS MESSAGE FOR DELIVERY. Nothing weaker.
   *
   * This used to be `true` in demo mode, for a message that was never sent to
   * anybody. Every counter, metric and digest downstream inherited that, so a
   * deployment with no sending server reported campaigns as sent, recorded
   * "sent" events against addresses that were never contacted, and burned the
   * warm-up allowance — while not one message existed. The owner's report was
   * "all messages send never reached inbox", and the platform's own screens had
   * been agreeing that they had.
   *
   * `ok` therefore means accepted by a provider. It is never true for a message
   * that did not leave the machine.
   */
  ok: boolean;
  mode: "live" | "demo";
  provider: string;
  id: string | null;
  filteredOut: EmailVerdict[];
  detail: string;
  /**
   * WHY it did not go, when it did not. `not_configured` is deliberately its own
   * value: "200 addresses failed" sends somebody off to clean their list, when
   * the truth is that this deployment has no sending server and the list was
   * never the problem.
   */
  /**
   * `crashed` is the one that took a month to name.
   *
   * Every other value here is a DECISION this function made. `crashed` means it
   * never got to make one — something threw and the caller was handed an
   * exception instead of a result. The caller's own catch then reported
   * "unknown: the send did not complete", which names no problem and points at
   * the mail settings, so the settings were checked over and over while the
   * actual fault was somewhere else entirely.
   */
  failure?: "not_configured" | "halted" | "hygiene" | "provider" | "crashed" | "shape";

  /**
   * `shape` is about the MESSAGE, not the recipients.
   *
   * `hygiene` already means "these addresses were refused". `shape` means the
   * addresses were fine and the message itself could not lawfully or safely be
   * sent as bulk — today that is exactly one thing: no one-click unsubscribe
   * link, which fails Gmail's and Yahoo's sender rules and the opt-out PECR
   * requires. Collapsing it into `hygiene` would send somebody to clean a list
   * that has nothing wrong with it.
   */
};

/**
 * Send a whole campaign batch over one authenticated SMTP session.
 *
 * Hygiene still runs per address — an unsendable one is filtered before the
 * provider is contacted, exactly as in the single send — and every message keeps
 * its own personalised subject, body, tracking and unsubscribe link. Only the
 * connection is shared.
 *
 * Falls back to the one-at-a-time path when no node is active, so demo mode
 * behaves exactly as before.
 */
/** Which path a batch actually took — surfaced so the send result can say so. */
export let lastBatchMode: "session" | "one-at-a-time" | "mixed" | "none" = "none";

/**
 * A CAMPAIGN CANNOT THROW EITHER, and for a worse reason than a single send.
 *
 * A batch that throws loses the per-recipient results, so nobody can say which
 * of two thousand messages went and which did not — and a retry then re-sends
 * the ones that did. Every recipient gets a `crashed` row instead, which is a
 * complete answer rather than an exception.
 */
export async function sendEmailBatch(
  items: { to: string; subject: string; html: string; listUnsubscribe?: string }[],
  common?: Parameters<typeof sendEmailBatchInner>[1],
): Promise<SendResult[]> {
  try {
    const { ensurePlatformKeys } = await import("@/backend/platform-keys");
    await ensurePlatformKeys();
    return await sendEmailBatchInner(items, common);
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    console.error(`[email] sendEmailBatch threw for ${items.length} recipients: ${err.message}\n${err.stack || "(no stack)"}`);
    const mode = emailIsConfigured() ? ("live" as const) : ("demo" as const);
    return items.map(() => ({
      ok: false, mode, provider: "crashed", id: null, filteredOut: [],
      failure: "crashed" as const,
      detail: `The sending code failed before any message was handed to a provider: ${err.message}. Nothing was sent, so this batch is safe to retry once the fault is fixed.`,
    }));
  }
}

/**
 * THE ONE-CLICK UNSUBSCRIBE URL FOR A BULK MESSAGE, DERIVED HERE.
 *
 * WHY IT MOVED INTO THE MAILER. `message-shape.ts` has always NAMED the absence
 * — it pushes "List-Unsubscribe — required on bulk mail by Google, Yahoo, Apple
 * and Microsoft" onto `missing` — and then the message went out anyway, because
 * nobody reads `missing`. The header was set only when a CALLER remembered to
 * pass a URL. `/api/email` and `/api/newsletter` do; `sendEmailBatch` called from
 * anywhere else sent bulk mail with no unsubscribe header at all.
 *
 * Driven against a real SMTP server, that is what came out: `List-ID` present,
 * `Feedback-ID` present, `List-Unsubscribe` absent. Since February 2024 that
 * fails Gmail's and Yahoo's bulk-sender requirements outright, which is the
 * single most direct way to keep a campaign out of the main inbox — and an
 * opt-out is also what PECR and CAN-SPAM require, so it is not only a
 * deliverability problem.
 *
 * The mailer is the ONE place that knows a message is bulk, so it is the one
 * place that can guarantee the header. Same lesson as §135, where
 * `transactional` reached the mailer and stopped there.
 *
 * Imported lazily because `email-events.ts` imports this module — a static
 * import would be a cycle. One source of truth for the sealed token either way.
 */
async function deriveListUnsubscribe(brandId: string, to: string, campaign: string): Promise<string | undefined> {
  if (!brandId || !to) return undefined;
  try {
    const { unsubscribeUrl } = await import("@/backend/email-events");
    return unsubscribeUrl(brandId, to, campaign);
  } catch {
    // A failure to build the link must not lose the send — but it must not
    // silently produce bulk mail with no opt-out either. The caller refuses
    // below when nothing could be derived.
    return undefined;
  }
}

async function sendEmailBatchInner(
  items: { to: string; subject: string; html: string; listUnsubscribe?: string }[],
  common: {
    from?: string; replyTo?: string;
    dkim?: { domain: string; selector: string; privateKeyPem: string };
    attachments?: EmailAttachment[];
    deadline?: number;
    /** Makes each message's bounce attributable to this brand and recipient. */
    brandId?: string;
    /** Named in the Feedback-ID so reputation is reported per campaign. */
    campaign?: string;
  } = {},
): Promise<SendResult[]> {
  const from = common.from || fromDefault();

  // A batch is marketing by definition, so the halt applies to all of it. The
  // check is here as well as in `sendEmail` because the pooled SMTP path below
  // does not go through `sendEmail` — a guard on one of two routes out is not a
  // guard.
  const halt = await haltFor("send", common.brandId);
  if (halt.halted) {
    return items.map(() => ({
      ok: false, mode: emailIsConfigured() ? "live" as const : "demo" as const, provider: "emergency-stop",
      id: null, filteredOut: [], failure: "halted" as const, detail: halt.message,
    }));
  }

  // Pre-send hygiene, before a connection is opened. Blocked addresses never
  // reach the provider — that is the "no bounce back" guarantee, and batching
  // must not weaken it.
  const verdicts = items.map((it) => ({ item: it, verdict: validateAddress(it.to) }));
  const sendableItems = verdicts.filter((v) => v.verdict.sendable);

  const results = new Map<string, SendResult>();
  for (const v of verdicts) {
    if (!v.verdict.sendable) {
      results.set(v.item.to, {
        ok: false, mode: emailIsConfigured() ? "live" : "demo", provider: "hygiene-filter",
        id: null, filteredOut: [v.verdict], failure: "hygiene",
        detail: `blocked pre-send: ${v.verdict.reason}`,
      });
    }
  }

  const fromDomain = angleAddr(from).split("@")[1] || "";
  const day = new Date().toISOString().slice(0, 10);
  // poolConfigured(), not the frozen constant — see the note on `smtpConfigured`.
  const node = poolConfigured() ? pickNode(fromDomain, day) : null;

  if (node && sendableItems.length) {
    try {
      // DERIVED FOR EVERY RECIPIENT THAT DID NOT BRING ONE. A caller that passes
      // a URL keeps it; one that forgot gets a correct sealed link instead of a
      // message that fails every large receiver's rules.
      const unsubFor = await Promise.all(sendableItems.map((v) =>
        v.item.listUnsubscribe
          ? Promise.resolve(v.item.listUnsubscribe)
          : deriveListUnsubscribe(common.brandId || "", v.verdict.email, common.campaign || "")));

      // BULK MAIL WITH NO OPT-OUT IS NOT SENT.
      //
      // Not a style rule. Since February 2024 a bulk sender without one-click
      // unsubscribe fails Google's and Yahoo's requirements, and an opt-out is
      // separately required by PECR and CAN-SPAM. Worse, the cost is shared: the
      // sending pool's reputation belongs to every tenant on it, so one campaign
      // that goes out malformed is charged against everybody else's inbox.
      //
      // Refusing is therefore the cheaper failure, and it names its own remedy
      // rather than leaving somebody to wonder why a campaign vanished.
      const noOptOut = sendableItems
        .map((v, i) => (unsubFor[i] ? null : v.verdict.email))
        .filter((e): e is string => Boolean(e));
      if (noOptOut.length) {
        return items.map(() => ({
          ok: false, mode: emailIsConfigured() ? ("live" as const) : ("demo" as const),
          provider: "refused", id: null, filteredOut: [],
          failure: "shape" as const,
          detail: `Nothing was sent: ${noOptOut.length} of ${sendableItems.length} recipients had no one-click unsubscribe link, `
            + `and bulk mail without one fails Gmail's and Yahoo's sender rules and the opt-out that PECR requires. `
            + `Pass \`brandId\` so the link can be built, or supply \`listUnsubscribe\` per message. `
            + `The reputation of the sending pool is shared with every other customer on it, which is why this refuses instead of sending.`,
        }));
      }

      const prepared = sendableItems.map((v, i) => ({
        to: v.verdict.email,
        subject: v.item.subject,
        html: v.item.html,
        extra: {
          replyTo: common.replyTo, dkim: common.dkim, listUnsubscribe: unsubFor[i],
          // Per recipient, so a failure says whose it was and which address died
          // instead of the intake guessing from the text of the notice — but
          // ONLY once MW_BOUNCE_HOST names a domain that can actually receive.
          // A VERP address on a subdomain with no MX is not bounce attribution,
          // it is an envelope sender the failure notice cannot reach, and that
          // is precisely what hid a month of undelivered mail.
          bounceReturnPath: (bounceHostConfigured() && common.brandId && bounceAddressFor(common.brandId, v.verdict.email)) || bounceReturnPath(),
          attachments: common.attachments,
          // A batch is marketing by definition — the halt above says so — so it
          // takes the bulk shape: List-ID, Precedence and a Feedback-ID that
          // lets a receiver judge ONE campaign rather than the whole domain.
          transactional: false, brandId: common.brandId, campaign: common.campaign,
        },
      }));

      // A few sessions in parallel, not one per message.
      //
      // Reusing a session removes the handshake, but each message still costs a
      // handful of round trips to the provider, so on a real link one session
      // alone does not fit a day's allowance into a single press. A small number
      // of concurrent sessions does, while staying far below the connection
      // limits providers actually enforce — they cap connections per hour much
      // harder than messages. Deliberately small: this is a reputation system,
      // not a benchmark.
      const streams = Math.max(1, Math.min(8, Number(process.env.SMTP_CONCURRENCY || 4)));
      const lanes: typeof prepared[] = Array.from({ length: streams }, () => []);
      prepared.forEach((item, idx) => lanes[idx % streams].push(item));

      const laneResults = await Promise.all(
        lanes.filter((l) => l.length).map((lane) => smtpSendMany(node, from, lane, { deadline: common.deadline })),
      );
      const batchResults = laneResults.flat();
      const accepted = batchResults.filter((r) => r.ok).length;
      if (accepted > 0) recordNodeSend(node.label, day, accepted);
      // One row per recipient, so a campaign that half-delivered is legible
      // afterwards instead of being a single number nobody can act on.
      const subjectOf = new Map(prepared.map((p) => [p.to, p.subject]));
      for (const r of batchResults) {
        // A session that never opened attempted nothing; recording it as an
        // attempt would put a failure in the ledger for a message that was
        // never sent, and the one-at-a-time retry records the real outcome.
        if (!r.ok && r.retryable) continue;
        void recordAttempt({
          to: r.to, subject: subjectOf.get(r.to) || "", providerId: r.ok ? String(r.id ?? "") : "",
          node: node.label, ok: r.ok, failure: r.ok ? "" : "provider", detail: r.ok ? "" : String(r.error ?? ""),
          at: new Date().toISOString(),
        });
      }
      const provider = getPool().length > 1 ? `smtp:${node.label}` : "smtp";
      lastBatchMode = "session";
      for (const r of batchResults) {
        // NOTHING WENT ON THE WIRE FOR THIS ONE — leave it ABSENT so the
        // one-at-a-time loop below picks it up and the HTTP provider gets its
        // turn. Recording it here is what stopped campaigns failing over.
        if (!r.ok && r.retryable) continue;
        results.set(r.to, {
          ok: r.ok, mode: "live", provider, id: r.id ?? null, filteredOut: [],
          // THE CATEGORY, CARRIED. It was computed two lines above for
          // `recordAttempt` and dropped here, so every batch failure reached the
          // campaign route with `failure` undefined — which `sendFailureOf` maps
          // to `unknown`, whose sentence is "the send did not complete". 250
          // failures reported with the one category that names no problem, while
          // the SMTP server had said exactly what was wrong.
          ...(r.ok ? {} : { failure: "provider" as const }),
          detail: r.ok ? (common.dkim ? "accepted (DKIM-signed)" : "accepted") : (r.error || "send failed"),
        });
      }
    } catch {
      // Session-level failure: fall through so every address still gets its own
      // attempt through the single-send path rather than the batch failing whole.
      lastBatchMode = "one-at-a-time";
    }
  } else {
    lastBatchMode = "one-at-a-time";
  }

  // Anything without a result — no SMTP node, a session that died, or a provider
  // pool that is not SMTP — goes through the original one-at-a-time path.
  //
  // The deadline is honoured HERE too. Without it, addresses the batch skipped
  // for time were immediately re-sent one at a time with no budget at all, which
  // undoes the stop and runs the function past its limit — the very failure the
  // deadline exists to prevent.
  //
  // An address the batch ATTEMPTED and failed is never retried here. The result
  // is already recorded, and re-sending it would mail anyone whose message the
  // server accepted just before the connection died a second time.
  const out: SendResult[] = [];
  const deadline = common.deadline ?? Number.POSITIVE_INFINITY;
  for (const it of items) {
    const existing = results.get(it.to);
    if (existing) { out.push(existing); continue; }
    // Out of budget: leave the rest ABSENT. The caller reads a missing result as
    // "never attempted", so they stay sendable on the next run.
    if (Date.now() >= deadline) break;
    out.push(await sendEmail({
      to: it.to, subject: it.subject, html: it.html,
      from: common.from, replyTo: common.replyTo, listUnsubscribe: it.listUnsubscribe,
      dkim: common.dkim, attachments: common.attachments,
    }));
  }
  return out;
}

/**
 * SEND ONE MESSAGE, AND NEVER THROW.
 *
 * This wrapper is the fix for a month of "mail sends nothing and we cannot say
 * why". `sendEmailInner` classifies every failure it DECIDES on — not_configured,
 * halted, hygiene, provider — and the caller reported `unknown` anyway, because
 * the interesting failures were not decisions. They were exceptions:
 *
 *   • `haltFor` reads the emergency-stop store. A storage error there threw
 *     before a single line of sending logic ran.
 *   • Anything else — a bad `MW_SENDING_POOL`, a malformed attachment, a
 *     socket that died between stages — had the same effect.
 *
 * A caller cannot classify an exception it did not create, so "the send did not
 * complete" was the honest limit of what it could say, and that sentence points
 * at the mail settings, which is where the time went.
 *
 * The remedy is structural rather than another catch at another call site:
 * ONE function, which always returns a `SendResult`. `crashed` carries the
 * message, and the stack goes to the log rather than the response — an SMTP or
 * provider message is safe to show, an internal stack is not.
 */
export async function sendEmail(opts: Parameters<typeof sendEmailInner>[0]): Promise<SendResult> {
  try {
    // The sending credentials can now be set in the admin account, so make sure
    // this instance has them before deciding whether sending is configured.
    // Same reason as the AI gateway: without it, a pool saved in the Admin
    // Control Centre would read as "sending is dark" until the instance
    // recycled. TTL-cached, never throws.
    const { ensurePlatformKeys } = await import("@/backend/platform-keys");
    await ensurePlatformKeys();
    return await sendEmailInner(opts);
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    console.error(`[email] sendEmail threw for ${opts.to}: ${err.message}\n${err.stack || "(no stack)"}`);
    return {
      ok: false,
      mode: emailIsConfigured() ? "live" : "demo",
      provider: "crashed",
      id: null,
      filteredOut: [],
      failure: "crashed",
      // NAMES THE FAULT, and says plainly that it is not the settings — because
      // the previous wording sent somebody to check the settings for a month.
      detail: `The sending code itself failed before it could reach a provider: ${err.message}. This is a fault in the send path, not a missing mail setting — changing SMTP_HOST, SMTP_USER or EMAIL_FROM will not affect it.`,
    };
  }
}

async function sendEmailInner(opts: {
  attachments?: EmailAttachment[];
  to: string;
  subject: string;
  html: string;
  from?: string;
  replyTo?: string;
  listUnsubscribe?: string; // RFC 8058 one-click unsubscribe URL
  /**
   * TRUE for one-to-one mail — a receipt, account access, a reply, a report
   * somebody asked for. It exempts the message from the emergency stop AND it
   * decides the message's shape on the wire: no unsubscribe header, no list
   * headers, no bulk precedence. See shared/message-shape.ts for why those two
   * jobs are the same decision.
   */
  transactional?: boolean;
  /** Scopes the emergency stop, and the List-ID / Feedback-ID on bulk mail. */
  brandId?: string;
  /** Names the campaign in the Feedback-ID, so a receiver can judge one send. */
  campaign?: string;
  /** Message-ID this answers. A threaded reply stays in the tab the thread is in. */
  inReplyTo?: string;
  /** RFC 3834: a machine wrote this without a person asking. */
  autoReply?: boolean;
  /** A better hand-written text alternative than the HTML can yield. */
  text?: string;
  // When the sending domain is authenticated (sending-domains.ts), the caller
  // passes its DKIM key so the message is signed as that domain — the inbox key.
  dkim?: { domain: string; selector: string; privateKeyPem: string };
}): Promise<SendResult> {
  // THE EMERGENCY STOP, CHECKED BEFORE THE PROVIDER IS CONTACTED.
  //
  // Transactional mail is deliberately exempt and that exemption lives here
  // rather than in the stop: a password reset, a receipt or a security notice
  // must survive the halt, because the incident that made somebody press the
  // button is exactly when they need to get back into their account.
  if (!opts.transactional) {
    const halt = await haltFor("send", opts.brandId);
    if (halt.halted) {
      return {
        ok: false,
        mode: emailIsConfigured() ? "live" : "demo",
        provider: "emergency-stop",
        id: null,
        filteredOut: [],
        failure: "halted",
        detail: halt.message,
      };
    }
  }

  const verdict = validateAddress(opts.to);
  const roleOk = opts.transactional && verdict.checks.role && verdict.valid && !verdict.checks.suppressed;
  if (!verdict.sendable && !roleOk) {
    // The "no bounce back" guarantee: unsendable addresses are filtered
    // here, before any provider is contacted.
    return {
      ok: false,
      mode: emailIsConfigured() ? "live" : "demo",
      provider: "hygiene-filter",
      id: null,
      filteredOut: [verdict],
      failure: "hygiene",
      detail: `blocked pre-send: ${verdict.reason}`,
    };
  }

  // NOTHING WAS SENT, SO THIS IS NOT A SUCCESS.
  //
  // Asked on demand rather than read off the module-level constant: that constant
  // is frozen at import, so "I set the variable and it is still in demo mode" was
  // unanswerable, which is a bad position to be in while mail is going nowhere.
  if (!emailIsConfigured()) {
    return {
      ok: false,
      mode: "demo",
      provider: "not-configured",
      id: null,
      filteredOut: [],
      failure: "not_configured",
      detail:
        "No sending server is configured on this deployment, so nothing left the machine. " +
        "Set our own sending pool: MW_SENDING_POOL, or SMTP_HOST/SMTP_USER/SMTP_PASS on our own domain. " +
        "MarketWar OS is the sending service — there is no outside provider to reach for.",
    };
  }

  let smtpError = "";
  if (poolConfigured()) {
    // Route through the pool: the sending domain gets a stable home node (its IP),
    // spreading domains across the fleet. One node → same as the single-node setup.
    const fromDomain = angleAddr(opts.from || fromDefault()).split("@")[1] || "";
    const day = new Date().toISOString().slice(0, 10);
    const node = pickNode(fromDomain, day);
    if (node) {
      // The same reconciliation the wire uses, so the ledger records the
      // addresses that were actually on the message rather than a second guess
      // at them.
      const identity = resolveSender({ from: opts.from || fromDefault(), authUser: node.user, bounce: bounceReturnPath() });
      try {
        // MINTED HERE, so the same value goes on the wire AND into the ledger.
        const messageId = messageIdFor(
          verdict.email, opts.subject,
          angleAddr(opts.from || fromDefault()).split("@")[1] || "",
        );
        const id = await sendViaSmtp(node, opts.from || fromDefault(), verdict.email, opts.subject, opts.html, {
          replyTo: opts.replyTo, dkim: opts.dkim, listUnsubscribe: opts.listUnsubscribe,
          bounceReturnPath: bounceReturnPath(), attachments: opts.attachments, messageId,
          // CARRIED ACROSS THE BOUNDARY. Nine call sites were already declaring
          // whether their message is one-to-one; until now that declaration
          // reached the emergency stop and went no further.
          transactional: opts.transactional, brandId: opts.brandId, campaign: opts.campaign,
          inReplyTo: opts.inReplyTo, autoReply: opts.autoReply, text: opts.text,
        });
        recordNodeSend(node.label, day, 1);
        // WRITE IT DOWN. The provider's queue id is the only thing that turns
        // "nothing sends" into a question their support desk can answer, and it
        // used to be discarded the moment it arrived. The two sender addresses
        // go with it, because a queue id alone cannot say WHO the relay thought
        // was sending.
        // `state: "accepted"` AND NOT "sent". The relay took the bytes; nothing
        // yet says the message arrived, and the word on the record has to be the
        // one that is true. See `shared/delivery-state.ts`.
        void recordAttempt({ to: verdict.email, subject: opts.subject, providerId: id, node: node.label, ok: true, failure: "", detail: "", headerFrom: identity.headerFrom, envelopeFrom: identity.envelopeFrom, messageId, state: "accepted", at: new Date().toISOString() });
        return { ok: true, mode: "live", provider: getPool().length > 1 ? `smtp:${node.label}` : "smtp", id, filteredOut: [], detail: opts.dkim ? "accepted (DKIM-signed)" : "accepted" };
      } catch (e) {
        // Capture the reason (safe — SMTP status lines carry no credentials) so a
        // failed send is diagnosable instead of a silent "pool-exhausted".
        smtpError = e instanceof Error ? e.message : String(e);
        void recordAttempt({ to: verdict.email, subject: opts.subject, providerId: "", node: node.label, ok: false, failure: "provider", detail: smtpError, headerFrom: identity.headerFrom, envelopeFrom: identity.envelopeFrom, at: new Date().toISOString() });
        // fall through to the HTTP pool on any SMTP failure
      }
    }
  }
  // NO OUTSIDE PROVIDER TO FALL BACK TO, BY DESIGN.
  //
  // Two HTTP branches used to sit here behind vendor API keys. Neither key was
  // ever set on any deployment, so neither branch had ever run — and the owner's
  // sending law is that MarketWar OS IS the email service provider, so neither
  // ever will. They are gone rather than left dormant: dead code that names a
  // provider we do not use is how a remedy sentence somewhere else ends up
  // telling an operator to go and buy one.
  //
  // Redundancy comes from OUR OWN fleet instead — `MW_SENDING_POOL` carries a
  // node per authenticated domain, and `pickNode` moves to another when one is
  // over its daily cap. Capacity is a node, never a vendor.

  return {
    ok: false,
    mode: "live",
    provider: "pool-exhausted",
    id: null,
    filteredOut: [],
    failure: "provider",
    detail: smtpError ? `SMTP send failed: ${smtpError}` : "all providers failed — send queued for retry",
  };
}
