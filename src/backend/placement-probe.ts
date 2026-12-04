// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// SEND A REAL MESSAGE TO MAILBOXES WE OWN, THEN GO AND LOOK WHERE IT LANDED.
//
// THE GAP THIS CLOSES, STATED PLAINLY. Everything this platform knew about
// deliverability was about the SHAPE of a message — authentication, stream,
// headers, the text part (§135). Shape is most of the signal and it is not the
// answer, and the review that shipped §135 said so in as many words: "the
// platform can say what shape a message has, and cannot yet tell you which tab
// it reached." This is the part that tells you.
//
// HOW IT WORKS, AND WHY EACH PIECE IS THAT WAY.
//
//   1. A token is minted and put in the SUBJECT. It is how the reader finds this
//      exact message later among everything else in a seed mailbox, and a
//      subject search is both fast and unambiguous.
//   2. The message goes out THROUGH THE ORDINARY SEND PATH — `sendEmailBatch`,
//      the bulk stream, the real From, the real DKIM key, the real headers. A
//      probe that took a shortcut would measure the shortcut. The whole value of
//      this is that the bytes a seed receives are the bytes a customer receives.
//   3. Each seed mailbox is then read over IMAP with BODY.PEEK and the folder
//      and Gmail labels are turned into a placement by `shared/placement.ts`.
//   4. A seed that does not answer is `missing`, and a report with anything
//      missing refuses to quote a rate. An unmeasured share is a guess.
//
// WHAT IT COSTS AND WHY IT IS ADMIN-ONLY. It sends real mail from the real
// sending domain. Run too often, from too many places, and the thing being
// measured is changed by the measuring — a sender that mails its own seeds all
// day looks to a receiver like a sender with terrible engagement. So the route
// that starts one requires a platform admin and the interval is deliberately
// coarse.
//
// WHAT IT CANNOT DO, SAID HERE RATHER THAN DISCOVERED LATER. Seeds are a SAMPLE
// of receivers, not a verdict about every recipient: Gmail's classifier is
// per-recipient and takes account of what that person has done with your mail
// before. A seed mailbox has no history, so it measures how a receiver treats a
// message from this domain to a STRANGER. That is the number that matters for
// cold outreach and it is the pessimistic end for an engaged list.

import { sendEmailBatch, validateAttachments, type EmailAttachment } from "@/backend/email";
import { wireBytesOf } from "@/shared/attachment-limits";
import { findByToken, type ImapConfig } from "@/backend/imap";
import { receivingProvider } from "@/backend/deliverability";
import { placementOf, placementReport, type PlacementReport, type SeedResult } from "@/shared/placement";

export type Seed = {
  address: string;
  imap: ImapConfig;
};

/**
 * The seed mailboxes, from `MW_SEED_MAILBOXES`.
 *
 * PLATFORM INFRASTRUCTURE, NOT CUSTOMER DATA — one set of mailboxes measures the
 * sending domain, which is shared by every brand on it. Held in an environment
 * variable rather than the database for the same reason the sending pool is:
 * they are credentials, and credentials do not belong in a collection a support
 * tool can page through.
 *
 * Shape (JSON array):
 *   [{"address":"seed1@gmail.com","host":"imap.gmail.com","port":993,
 *     "user":"seed1@gmail.com","pass":"<app password>"}]
 */
export function seeds(): Seed[] {
  const raw = (process.env.MW_SEED_MAILBOXES || "").trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((s) => ({
        address: String(s.address || s.user || "").trim().toLowerCase(),
        imap: {
          host: String(s.host || "").trim(),
          port: Number(s.port) || 993,
          user: String(s.user || s.address || "").trim(),
          pass: String(s.pass || ""),
        },
      }))
      .filter((s) => s.address && s.imap.host && s.imap.user && s.imap.pass);
  } catch {
    return [];
  }
}

export const seedsConfigured = (): boolean => seeds().length > 0;

/** What a caller needs to know before spending a probe. Never includes a password. */
export function seedStatus(): { configured: boolean; count: number; receivers: string[]; note: string } {
  const list = seeds();
  const receivers = [...new Set(list.map((s) => receivingProvider(s.address)))].sort();
  return {
    configured: list.length > 0,
    count: list.length,
    receivers,
    note: list.length
      ? `${list.length} seed mailbox(es) across ${receivers.join(", ")}.`
      : "No seed mailboxes are configured, so placement has never been measured on this deployment. "
        + "Set MW_SEED_MAILBOXES to a JSON array of mailboxes you own — one per receiver you care about — "
        + "and this becomes answerable. Until then nothing here is a measurement.",
  };
}

export type ProbeOutcome = {
  token: string;
  startedAt: string;
  /** What the SEND did, before anything was read. A probe nobody received is not a placement. */
  sent: number;
  failed: number;
  sendNote: string;
  results: SeedResult[];
  report: PlacementReport;
  /**
   * WAS AN ATTACHMENT PART OF THE MESSAGE THAT WAS MEASURED?
   *
   * This file already states the principle it exists on: "a probe that is
   * shaped differently from a campaign measures nothing about campaigns" — it
   * is the reason `brandId` was added, because without it the probe went out
   * with no `List-Unsubscribe` header while every real campaign carries one.
   *
   * AN ATTACHMENT IS PART OF THAT SHAPE, and it changes placement more than
   * most headers do: it moves the message into `multipart/mixed`, it multiplies
   * the size, and a share of receivers scan or refuse it. So a placement figure
   * measured on a plain message is not a figure about a campaign that carries a
   * brochure, and this field is what stops the two being read as one number.
   */
  measuredWithAttachment: boolean;
  /** The size of the measured message on the wire, so two reports are comparable. */
  wireBytes: number;
  /** Said plainly when the figure does not describe the message a customer sends. */
  shapeNote: string;
};

/**
 * WHAT THIS REPORT MEASURED — as a pure function, so it can be driven directly.
 *
 * Four return sites in `runPlacementProbe` need the same three fields, and a
 * mutation sweep made the reason to extract them concrete: the final return is
 * the only one where `measuredWithAttachment` can be true, and it is reachable
 * only on a deployment with seed mailboxes and a working relay. Hard-coding
 * that field to `true` therefore changed nothing any test could see. One
 * function, tested directly, is worth more than three assertions against paths
 * the environment decides.
 */
export function measuredShape(input: { withAttachment: boolean; wireBytes: number; measured: boolean }): {
  measuredWithAttachment: boolean;
  wireBytes: number;
  shapeNote: string;
} {
  const wireBytes = Math.max(0, Math.floor(input.wireBytes || 0));
  if (!input.measured) {
    return { measuredWithAttachment: false, wireBytes, shapeNote: "Nothing was measured, so there is no placement to describe." };
  }
  if (input.withAttachment) {
    return {
      measuredWithAttachment: true,
      wireBytes,
      shapeNote: `Measured WITH an attachment: ${(wireBytes / 1048576).toFixed(1)}MB on the wire. `
        + "This figure describes a campaign carrying a file of about that size, and no other.",
    };
  }
  return {
    measuredWithAttachment: false,
    wireBytes,
    shapeNote: "Measured WITHOUT an attachment. If your campaigns carry files, this figure does not describe them: "
      + "an attachment changes the MIME structure, multiplies the size, and a share of receivers scan or refuse it. "
      + "Run a probe with a representative file to get the number that matters for those sends.",
  };
}

/** The token that identifies one probe. Readable, so it can be found by hand too. */
export const probeToken = (now = Date.now()): string => `MWP-${now.toString(36).toUpperCase()}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run one probe end to end.
 *
 * `waitMs` exists because delivery is not instant and a read that happens too
 * early reports `missing` for a message that arrives a second later — which
 * would be the measurement lying in the most damaging direction. The default is
 * generous; callers running against a local relay can shorten it.
 */
export async function runPlacementProbe(opts: {
  from?: string;
  subject?: string;
  html?: string;
  waitMs?: number;
  now?: number;
  /**
   * Measure the message a customer actually sends, attachment and all.
   *
   * Refused before the send if it is over the wire ceiling, by the same rule
   * every campaign goes through — a probe allowed to exceed what a campaign may
   * send would measure a message the platform will not deliver.
   */
  attachment?: EmailAttachment;
  /**
   * INJECTABLE, so the one thing that makes this probe attachment-aware can be
   * PROVED: that the attachment reaches the send.
   *
   * A mutation sweep removed the attachment from the `sendEmailBatch` call and
   * nothing failed, because the send is only reached on a deployment with seed
   * mailboxes — so the probe would have gone out as a plain message while
   * reporting that it had measured one with a file. That is the worst kind of
   * wrong: a number that describes a different message than it claims to.
   * Feature code never passes this.
   */
  send?: typeof sendEmailBatch;
} = {}): Promise<ProbeOutcome> {
  const list = seeds();
  const token = probeToken(opts.now ?? Date.now());
  const startedAt = new Date(opts.now ?? Date.now()).toISOString();

  const attachments = opts.attachment ? [opts.attachment] : [];

  if (!list.length) {
    return {
      token, startedAt, sent: 0, failed: 0,
      sendNote: seedStatus().note,
      results: [],
      report: placementReport([]),
      // The size IS computed even here, because it is computable without a
      // seed — what is absent is the measurement, and the note says which.
      ...measuredShape({ withAttachment: attachments.length > 0, wireBytes: wireBytesOf({ html: "", attachments }), measured: false }),
    };
  }

  // THE SUBJECT CARRIES THE TOKEN AND READS LIKE A REAL MESSAGE. A subject of
  // pure machine noise is itself a spam signal, so the probe would measure the
  // probe rather than the sender.
  const subject = `${opts.subject || "Checking our email is reaching you"} [${token}]`;
  const html = opts.html
    || `<p>This is an automated delivery check sent to a mailbox we own.</p>`
    + `<p>It is how we find out whether our mail is reaching the inbox before we send anything to a customer.</p>`
    + `<p>Reference ${token}.</p>`;

  const items = list.map((s) => ({ to: s.address, subject, html }));
  // The ordinary bulk path: same builder, same headers, same DKIM key. A probe
  // that is shaped differently from a campaign measures nothing about campaigns.
  //
  // A brandId IS PART OF THAT SHAPE, and it was missing. Without one the mailer
  // cannot derive the one-click unsubscribe URL, so the probe went out without a
  // `List-Unsubscribe` header while a real campaign carries one — and since
  // February 2024 that header is one of the strongest placement signals Gmail
  // and Yahoo read. The probe was therefore measuring a message shaped
  // differently from the campaigns it exists to predict, which is the §140
  // defect in this very file wearing new clothes (the reachability check that
  // measured an address Stripe never touched).
  // THE SAME SIZE LAW AS A CAMPAIGN, applied before the send. A probe the
  // platform would refuse to send as a campaign cannot tell you anything about
  // campaigns.
  const sizeCheck = validateAttachments(attachments, { html });
  if (!sizeCheck.ok) {
    return {
      token, startedAt, sent: 0, failed: 0,
      sendNote: `The probe was not sent: ${sizeCheck.error}`,
      results: [], report: placementReport([]),
      ...measuredShape({ withAttachment: attachments.length > 0, wireBytes: sizeCheck.wireBytes, measured: false }),
    };
  }

  const sendResults = await (opts.send ?? sendEmailBatch)(items, {
    from: opts.from, campaign: "placement-probe", brandId: "placement-probe",
    ...(attachments.length ? { attachments } : {}),
  });
  const sent = sendResults.filter((r) => r.ok).length;
  const failed = sendResults.length - sent;

  if (!sent) {
    return {
      token, startedAt, sent, failed,
      sendNote: `Nothing left the machine: ${sendResults[0]?.detail || "the send path refused every seed"}. `
        + "Placement cannot be measured from a probe that was never delivered.",
      results: [],
      report: placementReport([]),
      ...measuredShape({ withAttachment: attachments.length > 0, wireBytes: sizeCheck.wireBytes, measured: false }),
    };
  }

  await sleep(opts.waitMs ?? 45_000);

  const results: SeedResult[] = [];
  for (const s of list) {
    let sighting = null;
    let evidence = "";
    try {
      sighting = await findByToken(s.imap, token);
      evidence = sighting
        ? `found in ${sighting.mailbox}${sighting.labels.length ? ` with labels ${sighting.labels.join(", ")}` : " (no Gmail labels offered)"}`
        : "not found in the inbox or any junk folder this server names";
    } catch (e) {
      // A MAILBOX WE COULD NOT READ IS NOT AN EMPTY MAILBOX. Reporting this as
      // "missing" is correct — it is missing from the measurement — and the
      // evidence says it was our reader that failed, not the receiver.
      evidence = `could not read this seed: ${e instanceof Error ? e.message : String(e)}`;
    }
    results.push({
      address: s.address,
      receiver: receivingProvider(s.address),
      placement: placementOf(sighting),
      evidence,
    });
  }

  return {
    token, startedAt, sent, failed,
    sendNote: `${sent} of ${list.length} seed(s) accepted by the relay${failed ? `, ${failed} refused` : ""}.`,
    results,
    report: placementReport(results),
    // THE SENTENCE THAT STOPS A NUMBER BEING READ AS MORE THAN IT IS. On every
    // report, not only when it is inconvenient.
    ...measuredShape({ withAttachment: attachments.length > 0, wireBytes: sizeCheck.wireBytes, measured: true }),
  };
}
