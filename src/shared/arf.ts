// A SPAM COMPLAINT, READ FROM THE REPORT THE RECEIVER SENDS US.
//
// THE GAP THIS CLOSES, AND IT IS THE WORST ONE IN THE MAIL STACK.
//
// `recordEvent` has handled complaints properly since it was written: a
// `complaint` event suppresses the address globally AND per brand, because a
// complaint is about the shared sending IPs rather than about one tenant's
// list. `deliverability.ts` has had `COMPLAINT_HALT_PCT = 0.3` — a threshold ten
// times stricter than the bounce one, which is correct, because a complaint is
// the single most damaging signal a sending domain can collect.
//
// NOTHING HAS EVER PRODUCED ONE. `type: "complaint"` was recorded nowhere in the
// codebase, so that halt could never fire and the complaint rate was always
// zero — not "low", structurally zero. A platform reporting a healthy complaint
// rate it is incapable of measuring is worse than one reporting nothing: the
// first is read as evidence.
//
// AND THE CLASSIFIER MADE IT WORSE, in two different directions. A feedback
// report arrives from the receiving provider's own mail system, carrying
// `Auto-Submitted: auto-generated`, so `classifyInbound` filed it as either:
//
//   • a BOUNCE, when the sender looked like a daemon — which suppresses the
//     address (right) but records the wrong event, inflating the bounce rate and
//     leaving the complaint rate at zero; or
//   • an AUTO-REPLY, when it did not — filed to the Inbox, no suppression at
//     all. A spam complaint read as an out-of-office.
//
// The second is the one that costs a sending domain. Somebody pressed "this is
// junk", their provider told us so, and we filed it next to "I am on holiday
// until Monday".
//
// HOW A COMPLAINT IS RECOGNISED, AND WHY NOT BY ITS WORDS. RFC 5965 defines the
// marker in the structure: `Content-Type: multipart/report;
// report-type=feedback-report`. That is a fact about the message, written by the
// reporting provider, and it is what this module reads. The prose in the
// human-readable part is written by whoever generated the report and says
// different things at every provider — matching on it would be a guess that
// suppresses live customers when it is wrong.
//
// THE SAME DISCIPLINE THE BOUNCE BRANCH ALREADY USES. `Original-Rcpt-To` is the
// report's own claim about who complained, and this module reads it — but the
// caller must prefer the VERP key from the envelope, which is a fact about the
// message WE sent. Microsoft's own feedback loop commonly redacts the recipient
// before sending the report, so the VERP path is not a fallback for
// malformed reports; it is the primary path for the largest reporter.

/** What the reporter says the complaint is about. RFC 5965 §7.3 registry. */
export const FEEDBACK_TYPES = ["abuse", "fraud", "virus", "other", "not-spam"] as const;
export type FeedbackType = (typeof FEEDBACK_TYPES)[number];

export type FeedbackReport = {
  /** Unrecognised values become "other" — the report is still a complaint. */
  feedbackType: FeedbackType;
  /** Who complained, as the REPORT claims. Often absent: Microsoft redacts it. */
  originalRcptTo: string;
  /** The envelope sender of the message complained about, as the report claims. */
  originalMailFrom: string;
  /** The Message-ID of the message complained about, when the report carries it. */
  originalMessageId: string;
  /** The domain the reporter says sent it. */
  reportedDomain: string;
  /** Whatever the report said the type was, before it was mapped. For the record. */
  rawType: string;
};

/**
 * IS THIS A FEEDBACK REPORT? Structure only.
 *
 * Reads `Content-Type` (and `content-type`, since a header map may be either
 * case) for the RFC 5965 marker. Nothing about the subject, the sender or the
 * body contributes: those are a guess, and a wrong guess here suppresses a
 * paying customer's address for ever.
 */
export function isFeedbackReport(headers: Readonly<Record<string, string>> | undefined): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "content-type") continue;
    // QUOTES STRIPPED, AND THAT WAS A REAL DEFECT CAUGHT BY ITS OWN TEST. RFC
    // 2045 lets a parameter value be a quoted string, and providers do quote
    // this one: `report-type="feedback-report"`. Matching the bare form only
    // meant a quoted report fell through to the branches below it and was filed
    // as a bounce or an auto-reply — the exact failure this module exists to
    // end, reintroduced by the module itself.
    const v = String(value ?? "").toLowerCase().replace(/\s+/g, "").replace(/["']/g, "");
    // Both halves required. `multipart/report` alone is a delivery-status
    // notification — a bounce — and treating one as a complaint would move
    // every bounce into the stricter threshold and halt sending.
    if (v.includes("multipart/report") && v.includes("report-type=feedback-report")) return true;
  }
  return false;
}

const MAX_SCAN = 20_000;

/** The one address in a header value, or "" — angle brackets, display names and all. */
function addressIn(raw: string): string {
  const s = String(raw ?? "").slice(0, 320);
  const angled = s.match(/<([^<>\s]+@[^<>\s]+)>/);
  const bare = angled ? angled[1] : (s.match(/[^\s<>,;:"()[\]]+@[^\s<>,;:"()[\]]+/) || [])[0] || "";
  const at = bare.indexOf("@");
  // A shape check, not a validation: anything without one `@` and a dot after
  // it is not an address, and an address is the only thing worth returning.
  if (at <= 0 || !bare.slice(at).includes(".")) return "";
  return bare.toLowerCase().replace(/[.,;]+$/, "");
}

/**
 * Parse the machine-readable part of a feedback report.
 *
 * Deliberately tolerant of SHAPE and strict about CONTENT. Providers emit this
 * part with different orderings, with and without the `message/feedback-report`
 * content-type line present in the body we were handed, and with the fields
 * folded or not. What is never tolerated is an address that is not an address,
 * or a feedback type invented by the reporter.
 *
 * Returns `null` only when there is nothing to read at all. A report whose
 * recipient is redacted still returns a record — the caller resolves the
 * recipient from the VERP key, which is the primary path for Microsoft.
 */
export function parseFeedbackReport(body: unknown): FeedbackReport | null {
  const text = String(body ?? "").slice(0, MAX_SCAN);
  if (!text.trim()) return null;

  const field = (name: string): string => {
    // Line-anchored, case-insensitive, and the FIRST occurrence wins. A report
    // carries the original message after the machine-readable part, so a later
    // `Message-ID:` belongs to the attached copy and is handled separately.
    const re = new RegExp(`^[ \\t]*${name}[ \\t]*:[ \\t]*(.*)$`, "im");
    const m = text.match(re);
    return m ? m[1].trim().slice(0, 320) : "";
  };

  const rawType = field("Feedback-Type").toLowerCase();
  const originalRcptTo = addressIn(field("Original-Rcpt-To"));
  const originalMailFrom = addressIn(field("Original-Mail-From"));
  const reportedDomain = field("Reported-Domain").toLowerCase().replace(/[^a-z0-9.-]/g, "").slice(0, 253);

  // The Message-ID of the complained-about message. It may appear in the
  // machine-readable part (`Original-Message-ID`) or only inside the attached
  // copy (`Message-ID`), so both are read, the explicit one first.
  const originalMessageId =
    field("Original-Message-ID").replace(/[^\x20-\x7E]/g, "").slice(0, 200)
    || field("Message-ID").replace(/[^\x20-\x7E]/g, "").slice(0, 200);

  // Nothing identifiable at all is not a report.
  if (!rawType && !originalRcptTo && !originalMailFrom && !originalMessageId) return null;

  return {
    // AN UNKNOWN TYPE IS STILL A COMPLAINT. A reporter inventing a value must
    // not turn a complaint into something this platform ignores, so anything
    // unrecognised becomes "other" and `rawType` keeps what was said.
    feedbackType: (FEEDBACK_TYPES as readonly string[]).includes(rawType) ? (rawType as FeedbackType) : "other",
    originalRcptTo,
    originalMailFrom,
    originalMessageId,
    reportedDomain,
    rawType,
  };
}

/**
 * Does this report mean "stop mailing this person"?
 *
 * `not-spam` is the one feedback type that must NOT suppress: it is a reporter
 * telling us a message was wrongly filed, which is good news. Suppressing on it
 * would mean a provider's correction removed a willing subscriber — the
 * complaint pipeline doing exactly the opposite of its job.
 */
export function suppressesOnComplaint(type: FeedbackType): boolean {
  return type !== "not-spam";
}

/** The sentence to quote rather than paraphrase. */
export const COMPLAINT_LAW =
  "A complaint is recognised from RFC 5965 structure, never from prose; the recipient comes from "
  + "the VERP key we minted, not from the report's own claim; and `not-spam` is a correction, not a complaint.";
