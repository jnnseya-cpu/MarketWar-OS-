// WHAT ACTUALLY HAPPENED TO THIS MESSAGE?
//
// THE DEFECT THIS EXISTS TO END, and it is the one that cost an owner
// confidence in their own platform.
//
// The send ledger recorded `ok: boolean`. That boolean means THE RECEIVING
// SERVER ACCEPTED THE BYTES — a 250 at the end of an SMTP conversation. It was
// read, by everyone including the person who built it, as "delivered". Between
// those two facts sit the receiver's own filtering, a junk-folder placement, and
// a silent drop with no notice of any kind. Microsoft is the most frequent
// silent-dropper of the three, which is precisely the provider the owner was
// comparing against.
//
// So "sent 2,129" was an acceptance count presented as a delivery count, and the
// honest replacement is not a better number — it is FIVE numbers, one of which
// says how much is unknown.
//
// THE STATE THAT MATTERS MOST IS `unconfirmed`. It means: accepted, no failure
// notice has arrived, and nothing has confirmed arrival either. The temptation
// is to call that delivered — every ESP does, and it is why their delivery rates
// read 99%. It is not delivery. It is the absence of evidence, and this platform
// has a standing rule against presenting a number as a measurement unless
// something counted it.
//
// `delivered` therefore requires POSITIVE evidence, and on this platform there
// is exactly one source of it: a seed mailbox we own, read back over IMAP by the
// placement probe. That is a sample rather than a census, which is said on every
// report rather than discovered later.

/** Every state a sent message can be in, and the order is the lifecycle. */
export const DELIVERY_STATES = [
  /** The relay took the bytes. This is NOT delivery and must never be read as it. */
  "accepted",
  /** A delivery notice came back: the mailbox refused it. */
  "bounced",
  /** A feedback report came back: somebody reported it as spam. */
  "complained",
  /** Accepted, no failure notice, and nothing confirming arrival. HONEST UNKNOWN. */
  "unconfirmed",
  /** Positive evidence of arrival. Only a mailbox we read ourselves produces this. */
  "delivered",
] as const;

export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** What came back about a message, if anything. */
export type Notice =
  | "none"
  /** A delivery-status notification said the mailbox refused it. */
  | "bounce"
  /** An RFC 5965 feedback report named it. */
  | "complaint"
  /** We read it in a mailbox we own. The only positive evidence there is. */
  | "seen_in_mailbox";

/**
 * How long a message waits before "no news" becomes `unconfirmed`.
 *
 * 72 hours, not 24. A receiving server may defer and retry for days before
 * giving up, and the notice arrives when it does — so a message marked
 * unconfirmed at 24 hours is routinely reclassified as bounced at 48. Settling
 * the state too early is the measurement lying in the direction that flatters
 * us, which is the direction that matters.
 */
export const CONFIRM_AFTER_HOURS = 72;

/**
 * The state of one message, given what has come back.
 *
 * TERMINAL STATES ARE TERMINAL, with one exception that is deliberate: a
 * complaint outranks a bounce. Both can arrive for one message — a mailbox that
 * reported it as spam may later be closed — and the complaint is the fact that
 * decides what to do about the sending domain, so it wins.
 *
 * `delivered` NEVER downgrades to unconfirmed, and `bounced` never upgrades to
 * delivered on the absence of further news. A state that can be improved by
 * waiting is a state that will be.
 */
export function deliveryStateAfter(input: {
  state: DeliveryState;
  notice: Notice;
  hoursSinceAccepted: number;
}): { state: DeliveryState; because: string } {
  const hours = Number.isFinite(input.hoursSinceAccepted) ? Math.max(0, input.hoursSinceAccepted) : 0;

  if (input.notice === "complaint") {
    return { state: "complained", because: "a feedback report named this message; a complaint outranks every other outcome" };
  }
  if (input.state === "complained") {
    return { state: "complained", because: "a complaint is terminal" };
  }
  if (input.notice === "bounce") {
    return { state: "bounced", because: "a delivery notice said the mailbox refused it" };
  }
  if (input.state === "bounced") {
    return { state: "bounced", because: "a bounce is terminal — silence afterwards is not arrival" };
  }
  if (input.notice === "seen_in_mailbox") {
    return { state: "delivered", because: "it was read in a mailbox we own, which is the only positive evidence of arrival there is" };
  }
  if (input.state === "delivered") {
    return { state: "delivered", because: "arrival was witnessed and does not expire" };
  }
  if (hours >= CONFIRM_AFTER_HOURS) {
    return {
      state: "unconfirmed",
      because: `${CONFIRM_AFTER_HOURS} hours with no failure notice. This is the ABSENCE of bad news, not evidence of arrival`,
    };
  }
  return { state: "accepted", because: "the relay took it; nothing has come back yet, and a notice can still arrive for days" };
}

export type ArrivalReport = {
  accepted: number;
  bounced: number;
  complained: number;
  unconfirmed: number;
  delivered: number;
  total: number;
  /** Known failures as a share of the total. The one rate that is MEASURED. */
  failureRate: number | null;
  /** Share of the total whose outcome nobody knows. */
  unknownShare: number;
  /**
   * The arrival rate — `null` unless every message has a known outcome.
   *
   * It is almost always null, and that is the honest answer. A platform that
   * quotes 99% delivery is counting "no bad news" as arrival.
   */
  arrivalRate: number | null;
  note: string;
};

/**
 * Count what is known and REFUSE to compute what is not.
 *
 * The §135 precedent in this codebase: a report with anything missing does not
 * quote a rate, because an unmeasured share is a guess. The same rule here, and
 * it is the whole point of the module — the number the owner was shown was a
 * guess wearing a percentage sign.
 */
export function arrivalReport(states: readonly DeliveryState[]): ArrivalReport {
  const count = (s: DeliveryState) => states.filter((x) => x === s).length;
  const accepted = count("accepted");
  const bounced = count("bounced");
  const complained = count("complained");
  const unconfirmed = count("unconfirmed");
  const delivered = count("delivered");
  const total = states.length;

  if (total === 0) {
    return {
      accepted: 0, bounced: 0, complained: 0, unconfirmed: 0, delivered: 0, total: 0,
      failureRate: null, unknownShare: 0, arrivalRate: null,
      note: "Nothing has been sent, so there is nothing to report.",
    };
  }

  const knownFailures = bounced + complained;
  const unknown = accepted + unconfirmed;
  const unknownShare = unknown / total;

  return {
    accepted, bounced, complained, unconfirmed, delivered, total,
    // Failures ARE measured: something came back and said so.
    failureRate: knownFailures / total,
    unknownShare,
    // Arrival is measured only when nothing is unknown, which needs seed
    // mailboxes across every receiver — so in practice this is null and says so.
    arrivalRate: unknown === 0 ? delivered / total : null,
    note: unknown === 0
      ? `Every message has a known outcome: ${delivered} arrived, ${knownFailures} failed.`
      : `${Math.round(unknownShare * 100)}% of these messages have NO KNOWN OUTCOME — accepted by the relay with nothing `
        + `coming back either way. That is not a delivery rate and this report will not quote one. `
        + `${knownFailures} known failure(s) and ${delivered} witnessed arrival(s) out of ${total}. `
        + `Configure seed mailboxes (MW_SEED_MAILBOXES) to measure arrival, and a bounce mailbox `
        + `(MW_BOUNCE_IMAP_HOST with CRON_SECRET) to hear about failures at all.`,
  };
}

/** The sentence to quote rather than paraphrase. */
export const DELIVERY_LAW =
  "Accepted is not delivered. A message with no failure notice is UNCONFIRMED, never delivered — "
  + "delivery needs positive evidence, and the only positive evidence is a mailbox we read ourselves.";
