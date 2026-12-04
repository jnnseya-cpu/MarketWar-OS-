// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// WHAT HAPPENS TO A MESSAGE THAT ARRIVES — one implementation, two front doors.
//
// THE GAP THIS CLOSES, AND IT WAS A PRODUCT GAP RATHER THAN A BUG. Every piece
// of receiving was built: classification (bounce / auto-reply / human), routing a
// failure back to the brand that sent it via the VERP envelope, the suppression
// ledger, the unified Inbox. All of it hung off ONE entry point,
// `/api/inbound/email`, which is an HTTP webhook that a mail node has to POST to
// — and no such node exists on this deployment.
//
// So nothing ever arrived, and the only way to learn why a message failed was to
// open the mailbox the envelope sender points at and read the delivery notice by
// hand. The owner's answer to that was the correct one: with a thousand customers
// sending from their own domains, nobody is opening a mailbox. A platform reads
// its own bounces.
//
// This file is the routing itself, lifted out of the route unchanged, so the
// webhook and the mailbox collector cannot drift into two different answers about
// what a bounce means. Behaviour is preserved exactly; only the seam is new.

import { saveInbound, classifyInbound } from "@/backend/inbound";
import { brandForDomain } from "@/backend/sending-domains";
import { brandFromReplyAddress, parseBounceAddress } from "@/backend/reply-routing";

export type InboundInput = {
  to: string;
  from: string;
  subject?: string;
  text?: string;
  html?: string;
  fromName?: string;
  receivedAt?: string;
  /** Raw headers when the source has them — RFC 3834 auto-submitted, and so on. */
  headers?: Record<string, string>;
};

import { parseFeedbackReport, suppressesOnComplaint } from "@/shared/arf";

export type InboundOutcome = {
  routed: "suppression" | "inbox" | "inbox (auto-reply)" | "ignored";
  why?: string;
  /** The address recorded as bounced, when one was identified. */
  suppressed?: string | null;
  /** The brand the message was attributed to, when one was found. */
  brandId?: string;
  note?: string;
  id?: string;
};

const emailOf = (s: string): string =>
  (s || "").match(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/)?.[0]?.toLowerCase() || "";

/**
 * Route one received message.
 *
 * CLASSIFY FIRST, THEN FIND THE OWNER — the order matters and reversing it drops
 * every bounce. A delivery failure is addressed to the Return-Path mailbox, which
 * is not a brand reply address and not a brand's sending domain, so resolving the
 * brand first makes it fall out as "no brand owns this" before the bounce branch
 * is ever reached. Found by driving a real DSN through the handler.
 */
export async function routeInbound(input: InboundInput): Promise<InboundOutcome> {
  const to = emailOf(String(input.to ?? ""));
  const from = emailOf(String(input.from ?? ""));
  const subject = typeof input.subject === "string" ? input.subject : "";
  const text = typeof input.text === "string" ? input.text : undefined;
  const html = typeof input.html === "string" ? input.html : undefined;
  const fromName = typeof input.fromName === "string" ? input.fromName : undefined;
  const receivedAt =
    typeof input.receivedAt === "string" && /^\d{4}-\d{2}-\d{2}T/.test(input.receivedAt)
      ? input.receivedAt
      : new Date().toISOString();
  const headers = (input.headers && typeof input.headers === "object" ? input.headers : {}) as Record<string, string>;

  if (!to || !from) return { routed: "ignored", note: "to and from are both required to route a message." };

  const { kind, why } = classifyInbound(from, to, subject, headers);

  // The reply address on our own reply host is tried FIRST, because it is the one
  // that works without the customer publishing any DNS at all. Then the recipient
  // domain, then the bounce subdomain, which carries the brand's domain inside it.
  const toDomain = to.split("@")[1] || "";
  const verp = parseBounceAddress(to);
  const brandId =
    verp?.brandId
    || brandFromReplyAddress(to)
    || (await brandForDomain(toDomain))
    // HYPHENS TOO. The bounce host is `<selector>bounce.<domain>` and the DKIM
    // selector is brand-scoped — `mwos-koda`, so `mwos-kodabounce.…` — which the
    // old `[a-z0-9]*` class could not match, dropping every bounce on a
    // multi-brand domain.
    || (await brandForDomain(toDomain.replace(/^[a-z0-9-]*bounce\./i, "")));

  // ──────────────────────────────────────────────────────────── a complaint
  //
  // The most damaging signal a sending domain can collect, and until now the
  // one the platform could not record. `recordEvent({type: "complaint"})` has
  // always done the right thing with it — suppress globally AND per brand,
  // because the complaint is about the shared sending IPs rather than one
  // tenant's list — and nothing ever called it.
  //
  // THE RECIPIENT COMES FROM THE VERP KEY, not from the report. That is the
  // same rule the bounce branch below follows, and here it is not a
  // belt-and-braces preference: Microsoft's feedback loop commonly REDACTS the
  // recipient before sending the report, so for the largest reporter the VERP
  // key is the only way to know who complained. The report's own
  // `Original-Rcpt-To` is used when it has one and the VERP key did not
  // resolve.
  if (kind === "complaint") {
    const report = parseFeedbackReport(text || html || "");
    let complainer = "";
    if (verp && brandId) {
      const { brandEvents } = await import("@/backend/email-events");
      const { recipientFromKey } = await import("@/backend/reply-routing");
      const sentTo = (await brandEvents(brandId).catch(() => []))
        .filter((e) => e.type === "sent")
        .map((e) => e.email);
      complainer = recipientFromKey(brandId, verp.key, sentTo);
    }
    if (!complainer && report?.originalRcptTo) complainer = report.originalRcptTo;

    if (!brandId) {
      return { routed: "ignored", why, note: "A spam complaint arrived for a recipient no brand owns." };
    }
    // `not-spam` IS A CORRECTION, NOT A COMPLAINT. A provider telling us a
    // message was wrongly filed is good news, and suppressing on it would mean
    // the complaint pipeline removing a willing subscriber — the opposite of
    // its job.
    const type = report?.feedbackType ?? "other";
    if (!suppressesOnComplaint(type)) {
      return { routed: "ignored", why, brandId, note: `A feedback report of type "${type}" is a correction, not a complaint. Nothing was suppressed.` };
    }
    if (!complainer) {
      // NOT SUPPRESSED, AND SAID SO. A complaint we cannot attribute is still a
      // fact about the sending domain, but suppressing a guess would remove a
      // live customer for ever. The report is filed for a person to read.
      const msg = await saveInbound({
        brandId, from, fromName, to, subject: subject || "Spam complaint",
        text, html, snippet: text || "", receivedAt, auto: true,
      }).catch(() => null);
      return {
        routed: "inbox", why, brandId, ...(msg ? { id: msg.id } : {}),
        note: "A spam complaint arrived with no recoverable recipient — the reporter redacted it and the return path carried no key. Filed for a person; nothing was suppressed on a guess.",
      };
    }
    const { recordEvent } = await import("@/backend/email-events");
    try {
      await recordEvent({ brandId, email: complainer, type: "complaint", at: receivedAt });
    } catch { /* best-effort, exactly as the bounce path is */ }
    // AND JOIN IT TO THE SEND. The report quotes our own Message-ID, which the
    // ledger now records, so the row stops saying `accepted` and starts saying
    // `complained` — the whole point of writing the id down.
    try {
      const { markNotice } = await import("@/backend/send-ledger");
      await markNotice({ notice: "complaint", messageId: report?.originalMessageId, to: complainer, at: receivedAt });
    } catch { /* the event above is the durable record */ }
    return { routed: "suppression", why, suppressed: complainer, brandId };
  }

  if (kind === "bounce") {
    // ONLY A REAL DELIVERY FAILURE MAY SUPPRESS AN ADDRESS, and only the address
    // the envelope names. The VERP recipient is a fact about the message we sent;
    // the body scrape is a guess about prose another mail server wrote, and a
    // wrong guess suppresses a live customer for ever.
    let failed = "";
    if (verp && brandId) {
      const { brandEvents } = await import("@/backend/email-events");
      const { recipientFromKey } = await import("@/backend/reply-routing");
      const sentTo = (await brandEvents(brandId).catch(() => []))
        .filter((e) => e.type === "sent")
        .map((e) => e.email);
      failed = recipientFromKey(brandId, verp.key, sentTo);
    }
    if (!failed) failed = emailOf(text || html || "");
    if (!brandId) {
      return { routed: "ignored", why, note: "A delivery failure arrived for a recipient no brand owns." };
    }
    if (failed && failed !== from) {
      const { recordEvent } = await import("@/backend/email-events");
      try {
        await recordEvent({ brandId, email: failed, type: "bounce", at: receivedAt });
      } catch { /* best-effort */ }
      // The same join for a delivery failure: the row stops reading `accepted`.
      //
      // NOT the notice's OWN `Message-ID`, which is the id of the bounce the
      // reporting server just wrote and would match nothing. What identifies
      // the message that failed is the id the notice QUOTES — `In-Reply-To` or
      // `References` where the generator sets them, and otherwise nothing, in
      // which case the recipient's address is the join and is declared a
      // fallback rather than passed off as an identifier.
      try {
        const { markNotice } = await import("@/backend/send-ledger");
        const quoted = String(
          headers["In-Reply-To"] ?? headers["in-reply-to"]
          ?? headers["References"] ?? headers["references"] ?? "",
        ).trim().split(/\s+/)[0] || "";
        await markNotice({ notice: "bounce", messageId: quoted, to: failed, at: receivedAt });
      } catch { /* the event above is the durable record */ }
    }
    return { routed: "suppression", why, suppressed: failed || null, brandId };
  }

  if (!brandId) return { routed: "ignored", why, note: "No brand owns this recipient address." };

  // An auto-reply is evidence a real person received it. It goes to the Inbox
  // flagged, so the customer sees it and it is not mistaken for a real reply.
  // KEEP THE MESSAGE-ID. It was already parsed out of the arriving headers and
  // then discarded, so every reply the platform sent started a NEW conversation
  // beside the one it was answering. Header names arrive in whatever case the
  // sending server used, so both spellings are looked for.
  const messageId = String(headers["Message-ID"] ?? headers["message-id"] ?? "").trim() || undefined;

  const msg = await saveInbound({
    brandId, from, fromName, to, subject, text, html, messageId,
    snippet: text || "", receivedAt, auto: kind === "auto-reply",
  });
  return { routed: kind === "auto-reply" ? "inbox (auto-reply)" : "inbox", why, brandId, id: msg.id };
}
