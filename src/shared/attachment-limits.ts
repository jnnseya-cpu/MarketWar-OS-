// HOW BIG IS THIS MESSAGE ON THE WIRE, AND WHO WILL REFUSE IT?
//
// THE DEFECT THIS CLOSES, AND IT IS THE ATTACHMENT VERSION OF "IT SAYS IT SENT
// AND NOTHING ARRIVED".
//
// The attachment cap was 20MB, and the comment above it said what it meant:
// "most inboxes reject over ~25MB total, and base64 inflates by ~4/3. Keep the
// ENCODED total under 20MB." The code underneath it then measured the DECODED
// size — it converted base64 length back to raw bytes and compared that to the
// limit. Measured, not argued:
//
//     a 19MB PDF  →  validateAttachments: ok, "19MB, inside the 20MB limit"
//                 →  actually on the wire: 26.00MB  (+36.8%)
//                 →  over the ~25MB cap the comment itself cites
//
// So a customer attaching a 19MB brochure is TOLD they are inside the limit, the
// platform accepts the campaign, and the receiver refuses the message. For a
// bulk send that is an entire campaign reported as sent and arriving nowhere —
// which is exactly the experience that costs an owner confidence in their own
// sending, and it is not a deliverability mystery. It is arithmetic in the wrong
// direction.
//
// THE FIX IS TO STOP ESTIMATING. `composeBody` already builds the exact body
// that goes on the wire, and it is already shared between the preview screen
// and the mailer precisely so the two cannot disagree about the shape of a
// message. So this module composes the message and MEASURES IT. There is no
// inflation factor to get wrong, no per-part overhead to forget — not the
// base64 33%, not the CRLF every 76 octets, not the boundary lines, not the
// part headers, not the HTML body itself, which also counts against the
// receiver's limit and was never in the old sum at all.
//
// WHY THE CAPS BELOW ARE OURS AND NOT THE VENDORS'. Published figures disagree
// with each other and with themselves: Microsoft's own support page says 20MB
// for internet accounts, third-party summaries say 25MB for Outlook.com, and
// Exchange Online's default is around 35MB but an administrator may set it
// anywhere from 10MB up — so the tenant you are mailing has a limit you cannot
// look up. A corporate gateway in front of it is commonly lower still.
//
// Therefore these are the figures WE ENFORCE, chosen to be safe across the
// receivers this platform actually mails, and they are not a promise about any
// vendor's current configuration. The only thing that settles what a specific
// receiver accepts is a measurement, which is what the placement probe is for.
//
// AND THE REAL ANSWER TO A LARGE FILE IS A LINK, not a bigger limit. The
// platform already hosts downloads on its own domain; a link costs no
// deliverability, cannot be stripped by a gateway, and tells you whether it was
// opened. A 19MB attachment to ten thousand people is 190GB on the wire and a
// reputation event.

import { composeBody, type BodyPart } from "@/shared/message-shape";

/**
 * The wire size this platform refuses to exceed, whoever the receiver is.
 *
 * 20MB, down from an effective ~26MB, because the lowest commonly documented
 * consumer figure is Microsoft's 20MB for internet accounts and it counts the
 * whole message rather than the attachment alone. A message over this is
 * refused before it is sent rather than after.
 */
export const WIRE_CEILING_BYTES = 20 * 1024 * 1024;

/**
 * Where a warning starts, and it is deliberately far below the ceiling.
 *
 * Corporate mail gateways commonly cap at 10MB, and they are over-represented
 * in exactly the audience this platform's customers sell to. A message between
 * these two figures will be delivered to most consumer receivers and refused by
 * a share of business ones — which is a thing to be told before the send, not
 * after it.
 */
export const WIRE_WARN_BYTES = 10 * 1024 * 1024;

/**
 * The figure we enforce per receiving provider, with the reason for each.
 *
 * `receivingProvider()` in `backend/deliverability.ts` produces these keys.
 * `unknown` carries the gateway figure rather than the consumer one, because an
 * address we cannot classify is most often a company's own domain, and guessing
 * generously there is how a message is accepted by us and refused by them.
 */
export const RECEIVER_WIRE_CAPS: { provider: string; capBytes: number; because: string }[] = [
  { provider: "gmail", capBytes: 25 * 1024 * 1024, because: "Google's documented send limit is 25MB, and it counts the encoded message." },
  { provider: "microsoft", capBytes: 20 * 1024 * 1024, because: "Microsoft's own support page gives 20MB for internet accounts, including the message text. Exchange Online tenants may allow more — or less, if an administrator lowered it." },
  { provider: "yahoo", capBytes: 25 * 1024 * 1024, because: "25MB is the commonly published figure; treated as the consumer norm." },
  { provider: "apple", capBytes: 20 * 1024 * 1024, because: "Published figures vary; the conservative consumer figure is used." },
  { provider: "unknown", capBytes: 10 * 1024 * 1024, because: "An address we cannot classify is usually a company domain behind its own gateway, and 10MB is the common corporate cap. Guessing generously here is how a message is accepted by us and refused by them." },
];

const capFor = (provider: string): number =>
  RECEIVER_WIRE_CAPS.find((r) => r.provider === provider)?.capBytes
  ?? RECEIVER_WIRE_CAPS.find((r) => r.provider === "unknown")!.capBytes;

/** The real size of a base64 payload once decoded — the human "file size". */
export function decodedBytes(base64: unknown): number {
  const s = String(base64 ?? "").replace(/\s+/g, "");
  if (!s) return 0;
  const padding = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((s.length * 3) / 4) - padding);
}

/**
 * THE MEASUREMENT. Compose the message and count its bytes.
 *
 * `encodeAttachment` is passed through so the caller can hand in the SAME
 * encoder the wire uses — the mailer owns filename sanitising and the
 * extension→type table, and measuring with a different encoder would measure a
 * different message. That is the whole reason `composeBody` lives in `shared`.
 *
 * What this does NOT count: the top-level headers (From, To, Subject,
 * DKIM-Signature and the rest) and SMTP dot-stuffing. Together they are a few
 * kilobytes on a message whose attachments are measured in megabytes, and the
 * ceiling above is set low enough to absorb them. Said here rather than
 * discovered later.
 */
export function wireBytesOf(input: {
  html?: string;
  text?: string;
  attachments?: readonly BodyPart[];
  encodeAttachment?: (a: BodyPart) => string[];
}): number {
  const composed = composeBody(
    String(input.html ?? ""),
    String(input.text ?? ""),
    [...(input.attachments ?? [])],
    input.encodeAttachment,
  );
  return Buffer.byteLength(composed.body, "utf8");
}

const mb = (bytes: number): string => `${(bytes / 1048576).toFixed(1)}MB`;

export type SizeVerdict = {
  /** False when the message must not be sent at all. */
  ok: boolean;
  wireBytes: number;
  /** The sum of the attachments as a person thinks of them. */
  fileBytes: number;
  level: "fine" | "warn" | "refuse";
  /** The share of named recipients whose receiver caps below this size, 0–1. */
  refusedShare: number;
  byProvider: { provider: string; recipients: number; capBytes: number; refuses: boolean }[];
  /** One sentence for a person, naming both figures. Never only the file size. */
  note: string;
};

/**
 * WILL THIS MESSAGE ARRIVE, AS FAR AS SIZE DECIDES IT?
 *
 * `recipientsByProvider` is optional: with it, the verdict names the SHARE of
 * the list that will refuse the message, which is the number that decides
 * whether to send. Without it the verdict is still correct — it just cannot say
 * how many people it affects.
 *
 * BOTH FIGURES ARE ALWAYS QUOTED. The old error told a customer "19MB, the
 * limit is 20MB" while putting 26MB on the wire, and a message that reports one
 * number while sending another is how somebody loses faith in their own
 * platform. The note says the file size AND the wire size, every time.
 */
export function sizeVerdict(input: {
  wireBytes: number;
  fileBytes?: number;
  recipientsByProvider?: Readonly<Record<string, number>>;
}): SizeVerdict {
  const wireBytes = Math.max(0, Math.floor(input.wireBytes || 0));
  const fileBytes = Math.max(0, Math.floor(input.fileBytes || 0));

  const counts = input.recipientsByProvider ?? {};
  const byProvider = Object.keys(counts)
    .filter((p) => Number(counts[p]) > 0)
    .map((provider) => {
      const capBytes = capFor(provider);
      return { provider, recipients: Math.floor(Number(counts[provider])), capBytes, refuses: wireBytes > capBytes };
    })
    .sort((a, b) => b.recipients - a.recipients);

  const total = byProvider.reduce((n, p) => n + p.recipients, 0);
  const refused = byProvider.filter((p) => p.refuses).reduce((n, p) => n + p.recipients, 0);
  const refusedShare = total > 0 ? refused / total : 0;

  const sizes = fileBytes > 0
    ? `${mb(fileBytes)} of files is ${mb(wireBytes)} on the wire once encoded`
    : `${mb(wireBytes)} on the wire`;

  if (wireBytes > WIRE_CEILING_BYTES) {
    return {
      ok: false, wireBytes, fileBytes, level: "refuse", refusedShare, byProvider,
      note: `${sizes}, over the ${mb(WIRE_CEILING_BYTES)} ceiling this platform will send. `
        + `Mail is base64-encoded in transit, so a file always weighs about a third more than it does on disk. `
        + `Host the file and send a link instead — it costs no deliverability, cannot be stripped by a gateway, and tells you whether it was opened.`,
    };
  }

  if (refusedShare > 0) {
    const worst = byProvider.filter((p) => p.refuses).map((p) => `${p.provider} (${mb(p.capBytes)})`).join(", ");
    return {
      ok: true, wireBytes, fileBytes, level: "warn", refusedShare, byProvider,
      note: `${sizes}. ${Math.round(refusedShare * 100)}% of this list is on a receiver that caps below it — ${worst}. `
        + `Those copies will be refused, and a refused copy counts against the sending domain the same as a bounce. Send a link to those recipients.`,
    };
  }

  if (wireBytes > WIRE_WARN_BYTES) {
    return {
      ok: true, wireBytes, fileBytes, level: "warn", refusedShare, byProvider,
      note: `${sizes}. Consumer mailboxes will take it; corporate gateways commonly cap at ${mb(WIRE_WARN_BYTES)} and a share of business recipients will refuse it. A link is safer for a business list.`,
    };
  }

  return {
    ok: true, wireBytes, fileBytes, level: "fine", refusedShare, byProvider,
    note: fileBytes > 0 ? `${sizes}, inside every receiver's limit.` : `${mb(wireBytes)} on the wire, inside every receiver's limit.`,
  };
}

/**
 * The sentence to quote rather than paraphrase, for anything that reports a
 * size to a person.
 */
export const SIZE_LAW =
  "A message is measured on the wire, never on disk: base64 encoding makes a file about a third heavier, "
  + "and the HTML body, the part headers and the MIME boundaries all count against the receiver's limit too.";
