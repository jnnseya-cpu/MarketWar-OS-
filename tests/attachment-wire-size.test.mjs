import test from "node:test";
import assert from "node:assert/strict";

// "IT SAYS IT SENT AND NOTHING ARRIVED" — THE ATTACHMENT VERSION.
//
// The owner's report was that bulk sending had become untrustworthy, and that
// they send attachments too. This file is the defect that was underneath it.
//
// The cap was 20MB and its comment said what it meant: "most inboxes reject
// over ~25MB total, and base64 inflates by ~4/3. Keep the ENCODED total under
// 20MB." The code then measured the DECODED total, so:
//
//     a 19MB PDF  →  "ok: 19MB, inside the 20MB limit"
//                 →  26.00MB on the wire
//                 →  over the ~25MB figure the comment itself cites
//
// A customer attaching a brochure was told they were inside the limit, the
// platform accepted the campaign, and the receiver refused the message. Not a
// deliverability mystery — arithmetic in the wrong direction, reported to the
// customer as a pass.
//
// Every assertion below is a MEASUREMENT of a composed message, not a check of
// an inflation factor. Estimating the size is how this went wrong the first
// time, so nothing here estimates it.

const limits = await import("../src/shared/attachment-limits.ts");
const email = await import("../src/backend/email.ts");
const preview = await import("../src/backend/email-preview.ts");

const MB = 1024 * 1024;
/** A real payload of `n` megabytes, base64-encoded as the wire would carry it. */
const file = (n, filename = "brochure.pdf") => ({
  filename,
  contentBase64: Buffer.alloc(Math.round(n * MB), 0x41).toString("base64"),
  contentType: "application/pdf",
});

// ────────────────────────────────────────────────── the defect, pinned exactly

test("the 19MB attachment that used to pass is refused, with both figures named", () => {
  const v = email.validateAttachments([file(19)], { html: "<p>Hello</p>", text: "Hello" });
  assert.equal(v.ok, false, "19MB of files is 26MB on the wire and must not be sent");
  // THE EXACT NUMBER THAT WAS WRONG. Not "about 26" — the composed bytes.
  assert.ok(v.wireBytes > 25 * MB, `wire was ${(v.wireBytes / MB).toFixed(2)}MB`);
  assert.ok(v.wireBytes < 27 * MB, `wire was ${(v.wireBytes / MB).toFixed(2)}MB`);
  // BOTH figures in the message. The old error quoted only the file size, which
  // is the number that was not the problem.
  assert.match(v.error, /19\.0MB of files/);
  assert.match(v.error, /26\.0MB on the wire/);
  assert.match(v.error, /link/, "and it says what to do instead");
});

test("the wire size is measured, never estimated", () => {
  // The inflation is a consequence, not an input. A message with no attachment
  // is its body and nothing else; adding a file adds the encoded file plus its
  // part headers plus the boundaries — all of it counted because all of it is
  // composed.
  const bare = limits.wireBytesOf({ html: "<p>x</p>" });
  const withFile = limits.wireBytesOf({ html: "<p>x</p>", attachments: [file(1)] });
  assert.ok(bare < 200, `a bare body should be tiny, was ${bare}`);
  // 1MB of file is at least 4/3 of a megabyte once encoded, and strictly more
  // once the line breaks and headers are counted.
  assert.ok(withFile > (4 / 3) * MB, `${withFile} should exceed the base64 floor`);
  assert.ok(withFile < 1.4 * MB, `${withFile} should not exceed it by much`);

  // AND THE HTML BODY COUNTS TOO, which the old sum left out entirely.
  const bigBody = limits.wireBytesOf({ html: "<p>" + "y".repeat(500_000) + "</p>", attachments: [file(1)] });
  assert.ok(bigBody > withFile + 400_000, "a half-megabyte body must show up in the total");
});

test("the measurement uses the encoder the WIRE uses, not a lookalike", async () => {
  // Measuring with a different encoder measures a different message. The two
  // encoders agree on an ordinary filename, which is why this is asserted where
  // they DISAGREE: the mailer sanitises a filename and caps it at 120
  // characters, so a 300-character name produces a materially shorter header on
  // the wire than the shared default would emit.
  const long = { ...file(0.01), filename: "a report with spaces and ünicode ".repeat(10) + ".pdf" };
  const withDefault = limits.wireBytesOf({ html: "<p>x</p>", attachments: [long] });
  const v = email.validateAttachments([long], { html: "<p>x</p>" });
  assert.ok(v.ok);
  assert.notEqual(v.wireBytes, withDefault,
    "validateAttachments must measure with the mailer's own encoder, which sanitises and caps the filename");
  assert.ok(v.wireBytes < withDefault, `${v.wireBytes} should be shorter than ${withDefault}`);
});

test("the file size a person sees is still reported, and it is not the limit", () => {
  const v = email.validateAttachments([file(3)], { html: "<p>Hi</p>" });
  assert.equal(v.ok, true);
  // `total` is the decoded figure — what the file weighs on disk.
  assert.ok(Math.abs(v.total - 3 * MB) < 2048, `${v.total} should be ~3MB`);
  // …and it is smaller than the wire figure, always.
  assert.ok(v.wireBytes > v.total, "the wire is always heavier than the disk");
  assert.equal(limits.decodedBytes(file(3).contentBase64), v.total);
  // Padding is handled: base64 of 1 and 2 bytes carries "==" and "=".
  assert.equal(limits.decodedBytes(Buffer.from("a").toString("base64")), 1);
  assert.equal(limits.decodedBytes(Buffer.from("ab").toString("base64")), 2);
  assert.equal(limits.decodedBytes(Buffer.from("abc").toString("base64")), 3);
  assert.equal(limits.decodedBytes(""), 0);
  assert.equal(limits.decodedBytes(null), 0);
});

// ──────────────────────────────────────────────── who refuses it, and how many

test("the verdict names the SHARE of the list that will refuse the message", () => {
  // 14MB of files is ~19MB on the wire: consumer mailboxes take it, a corporate
  // gateway at 10MB does not. The share is the number that decides whether to
  // send, and it was not available anywhere before.
  const v = email.validateAttachments([file(14)], {
    html: "<p>Hi</p>",
    recipientsByProvider: { microsoft: 600, gmail: 300, unknown: 100 },
  });
  assert.equal(v.ok, true, "it is sendable");
  assert.ok(Math.abs(v.refusedShare - 0.1) < 0.001, `share was ${v.refusedShare}`);
  assert.match(v.warning, /10% of this list/);
  assert.match(v.warning, /unknown \(10\.0MB\)/);
  assert.match(v.warning, /counts against the sending domain the same as a bounce/);
});

test("an address we cannot classify gets the CAUTIOUS cap, not the generous one", () => {
  // The direction that matters. An unclassified address is usually a company
  // domain behind its own gateway, and assuming a consumer limit there is how a
  // message is accepted by us and refused by them.
  const unknown = limits.RECEIVER_WIRE_CAPS.find((r) => r.provider === "unknown");
  const gmail = limits.RECEIVER_WIRE_CAPS.find((r) => r.provider === "gmail");
  assert.ok(unknown.capBytes < gmail.capBytes, "unknown must be the cautious one");
  assert.equal(unknown.capBytes, 10 * MB);
  // Every cap carries its reasoning, so a figure can be argued with rather than
  // merely obeyed — none of these is a vendor promise.
  for (const r of limits.RECEIVER_WIRE_CAPS) {
    assert.ok(r.because.length > 30, `${r.provider} must say why`);
    assert.ok(r.capBytes > 0 && r.capBytes <= 25 * MB, `${r.provider}: ${r.capBytes}`);
  }
});

test("a message inside every cap says so, and says nothing alarming", () => {
  const v = limits.sizeVerdict({ wireBytes: 2 * MB, fileBytes: 1.4 * MB, recipientsByProvider: { gmail: 10, unknown: 5 } });
  assert.equal(v.level, "fine");
  assert.equal(v.refusedShare, 0);
  assert.match(v.note, /inside every receiver's limit/);
  // With no recipients named the verdict is still correct — it just cannot say
  // how many people it affects.
  const blind = limits.sizeVerdict({ wireBytes: 2 * MB });
  assert.equal(blind.level, "fine");
  assert.deepEqual(blind.byProvider, []);
  assert.equal(blind.refusedShare, 0);
});

test("the ceiling is a refusal, the gateway figure is a warning, and they are far apart", () => {
  assert.ok(limits.WIRE_WARN_BYTES < limits.WIRE_CEILING_BYTES);
  assert.equal(limits.WIRE_CEILING_BYTES, 20 * MB);
  assert.equal(limits.WIRE_WARN_BYTES, 10 * MB);
  // Just over the ceiling: refused, whoever the recipients are.
  const over = limits.sizeVerdict({ wireBytes: limits.WIRE_CEILING_BYTES + 1, recipientsByProvider: { gmail: 1000 } });
  assert.equal(over.ok, false);
  assert.equal(over.level, "refuse");
  // Just under: sendable, and warned about because it is over the gateway figure.
  const under = limits.sizeVerdict({ wireBytes: limits.WIRE_CEILING_BYTES - 1, recipientsByProvider: { gmail: 1000 } });
  assert.equal(under.ok, true);
  assert.equal(under.level, "warn");
});

// ───────────────────────────────────────────── the pre-send panel, and the probe

test("the pre-send panel blocks a campaign the platform will not deliver", () => {
  const checks = preview.previewChecks({
    subject: "Our winter brochure",
    html: "<p>Here it is.</p>",
    rendered: [{ subject: "Our winter brochure", html: "<p>Here it is.</p>" }],
    recipients: 1000,
    attachments: [file(19)],
    recipientsByProvider: { microsoft: 1000 },
  });
  const blocker = checks.find((c) => c.level === "blocker" && /on the wire/.test(c.message));
  assert.ok(blocker, `no size blocker among: ${checks.map((c) => c.level + ":" + c.message.slice(0, 40)).join(" | ")}`);

  // And a campaign with a file a share of the list will refuse is a WARNING,
  // not a blocker: it is the customer's call, made with the number in front of
  // them.
  const warned = preview.previewChecks({
    subject: "Our winter brochure",
    html: "<p>Here it is.</p>",
    rendered: [{ subject: "Our winter brochure", html: "<p>Here it is.</p>" }],
    recipients: 1000,
    attachments: [file(14)],
    recipientsByProvider: { unknown: 1000 },
  });
  const warn = warned.find((c) => c.level === "warning" && /of this list is on a receiver that caps below it/.test(c.message));
  assert.ok(warn, "a share of the list refusing it must be surfaced before the send");

  // NO ATTACHMENTS, NO SIZE CHECK. A campaign without a file must not acquire a
  // new warning it cannot act on.
  const plain = preview.previewChecks({
    subject: "Our winter news",
    html: "<p>Here it is.</p>",
    rendered: [{ subject: "Our winter news", html: "<p>Here it is.</p>" }],
    recipients: 1000,
  });
  assert.equal(plain.filter((c) => /on the wire/.test(c.message)).length, 0);
});

test("a placement figure says whether it measured a message with a file", async () => {
  // THE PRINCIPLE THIS FILE'S OWN COMMENTS ALREADY STATE: a probe shaped
  // differently from a campaign measures nothing about campaigns. It is why
  // `brandId` was added — without it the probe carried no `List-Unsubscribe`
  // while every real campaign does. An attachment is part of that shape too.
  const probe = await import("../src/backend/placement-probe.ts");
  const out = await probe.runPlacementProbe({ now: 1764000000000 });
  // No seeds are configured here, so there is no measurement — and the outcome
  // says that rather than quoting a rate.
  assert.equal(out.sent, 0);
  assert.equal(out.measuredWithAttachment, false);
  assert.match(out.sendNote, /No seed mailboxes are configured/);
  assert.match(out.shapeNote, /Nothing was measured/);
  assert.equal(probe.seedStatus().configured, false);
  assert.match(probe.seedStatus().note, /nothing here is a measurement/);
});

test("a placement report always says what shape of message it measured", async () => {
  const probe = await import("../src/backend/placement-probe.ts");
  // WITH a file: the figure describes that campaign and says so.
  const withFile = probe.measuredShape({ withAttachment: true, wireBytes: 14 * MB, measured: true });
  assert.equal(withFile.measuredWithAttachment, true);
  assert.match(withFile.shapeNote, /WITH an attachment/);
  assert.match(withFile.shapeNote, /14\.0MB on the wire/);

  // WITHOUT one: the figure must not be read as describing a campaign that
  // carries a brochure, and the note says exactly why not.
  const plain = probe.measuredShape({ withAttachment: false, wireBytes: 2048, measured: true });
  assert.equal(plain.measuredWithAttachment, false);
  assert.match(plain.shapeNote, /WITHOUT an attachment/);
  assert.match(plain.shapeNote, /does not describe them/);

  // Nothing measured is never reported as a measurement, whatever was attached.
  for (const withAttachment of [true, false]) {
    const none = probe.measuredShape({ withAttachment, wireBytes: 9 * MB, measured: false });
    assert.equal(none.measuredWithAttachment, false, "an unsent probe measured nothing");
    assert.match(none.shapeNote, /Nothing was measured/);
    // …and the size it WOULD have been is still reported, because that part is
    // computable without a seed mailbox.
    assert.equal(none.wireBytes, 9 * MB);
  }
  assert.equal(probe.measuredShape({ withAttachment: true, wireBytes: -5, measured: true }).wireBytes, 0);
});

test("a probe with a file reports the size even when it cannot measure placement", async () => {
  const probe = await import("../src/backend/placement-probe.ts");
  const out = await probe.runPlacementProbe({ attachment: file(1), now: 1764000000000 });
  // No seeds here, so nothing was measured — but the size was computable and is
  // reported, and the flag tells the truth about which is which.
  assert.equal(out.measuredWithAttachment, false, "nothing was measured, so nothing was measured WITH a file");
  assert.ok(out.wireBytes > MB, `the size was still computed: ${out.wireBytes}`);
  assert.match(out.shapeNote, /Nothing was measured/);
});

test("the attachment actually reaches the send, not just the report", async () => {
  // THE PROPERTY THAT MAKES AN ATTACHMENT-AWARE PROBE MEAN ANYTHING. Removing
  // the attachment from the send call leaves a probe that goes out as a plain
  // message and reports that it measured one with a file — a figure describing
  // a different message than it claims to, which is worse than no figure.
  const probe = await import("../src/backend/placement-probe.ts");
  const saved = process.env.MW_SEED_MAILBOXES;
  process.env.MW_SEED_MAILBOXES = JSON.stringify([
    { address: "seed@example.com", host: "imap.example.com", port: 993, user: "seed@example.com", pass: "x" },
  ]);
  const calls = [];
  try {
    await probe.runPlacementProbe({
      attachment: file(1),
      now: 1764000000000,
      waitMs: 0,
      send: async (items, common) => {
        calls.push({ items: items.length, attachments: common?.attachments?.length ?? 0 });
        // Refuse, so the probe stops before IMAP — the send call is what is
        // being asserted, not the read.
        return items.map(() => ({ ok: false, detail: "refused by the test" }));
      },
    });
  } finally {
    if (saved === undefined) delete process.env.MW_SEED_MAILBOXES;
    else process.env.MW_SEED_MAILBOXES = saved;
  }
  assert.equal(calls.length, 1, "the probe reached the send");
  assert.equal(calls[0].attachments, 1, "and carried the attachment to it");
});

test("the size law is one sentence, and it is quotable", () => {
  assert.match(limits.SIZE_LAW, /measured on the wire, never on disk/);
  assert.match(limits.SIZE_LAW, /a third heavier/);
});

test("the old constant is still exported, and no longer decides anything", () => {
  // The additive law: other modules import it. What changed is that it is not
  // the check any more — a 19MB file is under it and is refused.
  assert.equal(email.MAX_ATTACHMENT_BYTES, 20 * MB);
  assert.equal(email.validateAttachments([file(19)], { html: "<p>x</p>" }).ok, false);
  assert.ok(email.validateAttachments([file(19)], { html: "<p>x</p>" }).total < email.MAX_ATTACHMENT_BYTES,
    "the file is under the old constant, which is exactly how it used to pass");
});

test("the other refusals still hold — they were right before", () => {
  const exe = { filename: "invoice.exe", contentBase64: Buffer.alloc(16).toString("base64") };
  assert.equal(email.validateAttachments([exe]).ok, false);
  assert.match(email.validateAttachments([exe]).error, /executable/);

  const many = Array.from({ length: 11 }, () => file(0.01));
  assert.equal(email.validateAttachments(many).ok, false);
  assert.match(email.validateAttachments(many).error, /Too many/);

  const empty = [{ filename: "x.pdf", contentBase64: "" }];
  assert.equal(email.validateAttachments(empty).ok, false);
  assert.match(email.validateAttachments(empty).error, /no content/);

  // And no attachments at all is fine, with nothing on the wire.
  const none = email.validateAttachments(undefined);
  assert.equal(none.ok, true);
  assert.equal(none.wireBytes, 0);
});
