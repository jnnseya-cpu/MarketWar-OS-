import test from "node:test";
import assert from "node:assert/strict";

// THE COMPLAINT THAT COULD NEVER BE RECORDED, AND THE WORD "SENT" THAT WAS NOT TRUE.
//
// Two defects, one cause: the platform could not tell the difference between
// what it had been TOLD about a message and what it had ASSUMED.
//
//   1. `recordEvent({type: "complaint"})` has always done the right thing —
//      suppress globally AND per brand, because a complaint is about the shared
//      sending IPs rather than one tenant's list — and NOTHING EVER CALLED IT.
//      `COMPLAINT_HALT_PCT = 0.3` could not fire, so the complaint rate was not
//      low, it was structurally zero. Worse: a feedback report arriving from the
//      provider's mail system was filed as a BOUNCE when the sender looked like
//      a daemon (wrong event, inflated bounce rate, complaint rate still zero)
//      or as an AUTO-REPLY when it did not — a spam complaint filed next to "I
//      am on holiday until Monday", suppressing nothing.
//
//   2. `ok: true` in the send ledger means THE RELAY TOOK THE BYTES, and it was
//      read as "delivered" by everyone including whoever wrote it. "Sent 2,129"
//      was an acceptance count presented as a delivery count.
//
// Every test below drives the real classifier, the real router or the real
// ledger. The ARF fixtures are shaped like the reports the providers actually
// send, including the one that matters most: Microsoft's, which REDACTS the
// recipient.

const arf = await import("../src/shared/arf.ts");
const ds = await import("../src/shared/delivery-state.ts");
const inbound = await import("../src/backend/inbound.ts");
const ledger = await import("../src/backend/send-ledger.ts");

const AT = "2026-12-04T10:00:00.000Z";

/** A feedback report shaped like the ones providers send. */
const report = ({ type = "abuse", rcpt = "complainer@hotmail.com", msgid = "<abc.def@marketwaros.com>" } = {}) => ({
  headers: {
    "Content-Type": 'multipart/report; report-type=feedback-report; boundary="b1"',
    "Auto-Submitted": "auto-generated",
    From: "staff@hotmail.com",
  },
  body: [
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "This is an email abuse report for an email message received from IP 1.2.3.4.",
    "--b1",
    "Content-Type: message/feedback-report",
    "",
    `Feedback-Type: ${type}`,
    "User-Agent: SomeFBL/1.0",
    "Version: 1",
    "Original-Mail-From: <news@marketwaros.com>",
    ...(rcpt ? [`Original-Rcpt-To: <${rcpt}>`] : []),
    "Arrival-Date: Thu, 04 Dec 2026 09:00:00 +0000",
    "Reported-Domain: marketwaros.com",
    "Source-IP: 1.2.3.4",
    "--b1",
    "Content-Type: message/rfc822",
    "",
    "From: news@marketwaros.com",
    `Message-ID: ${msgid}`,
    "Subject: Our winter brochure",
    "--b1--",
  ].join("\r\n"),
});

// ─────────────────────────────────────────── 1. recognising a complaint at all

test("a feedback report is recognised from STRUCTURE, never from prose", () => {
  const r = report();
  assert.equal(arf.isFeedbackReport(r.headers), true);
  // Lower-case keys too: a header map may arrive either way.
  assert.equal(arf.isFeedbackReport({ "content-type": 'multipart/report; report-type=feedback-report' }), true);
  // Whitespace and ordering vary by provider.
  assert.equal(arf.isFeedbackReport({ "Content-Type": 'multipart/report;\r\n report-type="feedback-report";' }), true);

  // BOTH HALVES REQUIRED. `multipart/report` on its own is a delivery-status
  // notification — a bounce — and reading one as a complaint would move every
  // bounce into a threshold ten times stricter and halt sending.
  assert.equal(arf.isFeedbackReport({ "Content-Type": "multipart/report; report-type=delivery-status" }), false);
  assert.equal(arf.isFeedbackReport({ "Content-Type": "text/plain" }), false);
  assert.equal(arf.isFeedbackReport({}), false);
  assert.equal(arf.isFeedbackReport(undefined), false);

  // AND ONLY FROM `Content-Type`. A mutation that scanned EVERY header for the
  // marker survived the first version of this test, because "this is an abuse
  // report" does not contain the marker — the fixture was too weak for the
  // attack. The real one is a header that quotes the marker verbatim: a reply
  // whose subject carries it, or a forwarded report. If any header could
  // trigger this, a customer could suppress their own address by quoting a
  // specification.
  assert.equal(
    arf.isFeedbackReport({ Subject: "multipart/report; report-type=feedback-report", "Content-Type": "text/plain" }),
    false,
    "only Content-Type may declare a message a feedback report",
  );
  assert.equal(
    arf.isFeedbackReport({ "X-Original-Content-Type": 'multipart/report; report-type=feedback-report' }),
    false,
    "and a header merely NAMED like it does not count",
  );
  assert.equal(arf.isFeedbackReport({ Subject: "this is an abuse report", "Content-Type": "text/plain" }), false);
});

test("the classifier reads a complaint BEFORE every branch that used to claim it", () => {
  const r = report();
  const c = inbound.classifyInbound("staff@hotmail.com", "b.acme.x.y@bounce.marketwaros.com", "complaint", r.headers);
  assert.equal(c.kind, "complaint", c.why);
  assert.match(c.why, /5965|spam/i);

  // THE TWO WAYS IT USED TO GO WRONG, pinned. A report from a daemon-looking
  // address was a "bounce"; one that merely marked itself auto-submitted was an
  // "auto-reply" filed to the Inbox with no suppression at all.
  const fromDaemon = inbound.classifyInbound("mailer-daemon@hotmail.com", "x@bounce.marketwaros.com", "report", r.headers);
  assert.equal(fromDaemon.kind, "complaint", "a complaint from a daemon address is still a complaint");
  const quiet = inbound.classifyInbound("fbl@some-provider.net", "x@marketwaros.com", "Abuse report", r.headers);
  assert.equal(quiet.kind, "complaint", "and one that does not look like a daemon must not become an auto-reply");

  // The other kinds still classify as they did — this is an addition, not a
  // reshuffle.
  assert.equal(inbound.classifyInbound("mailer-daemon@x.com", "a@b.com", "Undelivered Mail Returned to Sender", {}).kind, "bounce");
  assert.equal(inbound.classifyInbound("someone@x.com", "a@b.com", "Out of office", {}).kind, "auto-reply");
  assert.equal(inbound.classifyInbound("someone@x.com", "a@b.com", "Re: your email", {}).kind, "human");
});

// ───────────────────────────────────────────────── 2. reading the report itself

test("the machine-readable part is parsed, and an invented type is still a complaint", () => {
  const p = arf.parseFeedbackReport(report().body);
  assert.equal(p.feedbackType, "abuse");
  assert.equal(p.originalRcptTo, "complainer@hotmail.com");
  assert.equal(p.originalMailFrom, "news@marketwaros.com");
  assert.equal(p.originalMessageId, "<abc.def@marketwaros.com>");
  assert.equal(p.reportedDomain, "marketwaros.com");

  // A reporter inventing a value must not turn a complaint into something this
  // platform ignores.
  const odd = arf.parseFeedbackReport(report({ type: "something-new" }).body);
  assert.equal(odd.feedbackType, "other");
  assert.equal(odd.rawType, "something-new");

  // Nothing identifiable is not a report.
  assert.equal(arf.parseFeedbackReport(""), null);
  assert.equal(arf.parseFeedbackReport(null), null);
  assert.equal(arf.parseFeedbackReport("just some prose with no fields at all"), null);
});

test("MICROSOFT REDACTS THE RECIPIENT, and the report is still usable", () => {
  // The case that decides whether this feature works at all, because Microsoft
  // is the largest reporter and commonly omits the recipient. A parser that
  // returned null here would discard the complaints that matter most.
  const p = arf.parseFeedbackReport(report({ rcpt: "" }).body);
  assert.ok(p, "a redacted report is still a report");
  assert.equal(p.originalRcptTo, "", "and it honestly has no recipient");
  assert.equal(p.feedbackType, "abuse");
  assert.equal(p.originalMessageId, "<abc.def@marketwaros.com>", "the message is still identifiable");
});

test("an address that is not an address is not returned", () => {
  const malformed = [
    "Feedback-Type: abuse\r\nOriginal-Rcpt-To: <not-an-address>",
    "Feedback-Type: abuse\r\nOriginal-Rcpt-To: <@nodomain>",
    "Feedback-Type: abuse\r\nOriginal-Rcpt-To: <someone@localhost>",
  ];
  for (const body of malformed) {
    const p = arf.parseFeedbackReport(body);
    assert.equal(p.originalRcptTo, "", body.split("\r\n")[1]);
  }
  // A display name and angle brackets are normal and must work.
  const ok = arf.parseFeedbackReport('Feedback-Type: abuse\r\nOriginal-Rcpt-To: "A Person" <Someone@Example.COM>');
  assert.equal(ok.originalRcptTo, "someone@example.com", "and it is lower-cased, as every address is here");
});

test("`not-spam` is a CORRECTION and must not suppress anybody", () => {
  // The direction nobody thinks about: a provider telling us a message was
  // wrongly filed is good news, and suppressing on it would mean the complaint
  // pipeline removing a willing subscriber — the exact opposite of its job.
  assert.equal(arf.suppressesOnComplaint("not-spam"), false);
  for (const t of ["abuse", "fraud", "virus", "other"]) {
    assert.equal(arf.suppressesOnComplaint(t), true, t);
  }
  assert.equal(arf.parseFeedbackReport(report({ type: "not-spam" }).body).feedbackType, "not-spam");
});

// ──────────────────────────────────────── 3. accepted is not delivered

test("a message with no news is UNCONFIRMED, never delivered", () => {
  // THE WHOLE POINT. Every ESP calls this delivered, which is why their
  // delivery rates read 99%. It is the absence of bad news.
  const fresh = ds.deliveryStateAfter({ state: "accepted", notice: "none", hoursSinceAccepted: 1 });
  assert.equal(fresh.state, "accepted");
  assert.match(fresh.because, /nothing has come back yet/);

  const settled = ds.deliveryStateAfter({ state: "accepted", notice: "none", hoursSinceAccepted: ds.CONFIRM_AFTER_HOURS });
  assert.equal(settled.state, "unconfirmed");
  assert.match(settled.because, /ABSENCE of bad news/);

  // And the window is generous on purpose: a receiver may defer for days, so
  // settling at 24 hours would reclassify messages that bounce at 48.
  assert.ok(ds.CONFIRM_AFTER_HOURS >= 48, `${ds.CONFIRM_AFTER_HOURS}h is too eager`);
  assert.equal(ds.deliveryStateAfter({ state: "accepted", notice: "none", hoursSinceAccepted: 47 }).state, "accepted");
});

test("delivery needs POSITIVE evidence, and terminal states are terminal", () => {
  assert.equal(ds.deliveryStateAfter({ state: "accepted", notice: "seen_in_mailbox", hoursSinceAccepted: 1 }).state, "delivered");
  // A bounce never becomes a delivery by waiting.
  assert.equal(ds.deliveryStateAfter({ state: "bounced", notice: "none", hoursSinceAccepted: 999 }).state, "bounced");
  // A delivery never decays into an unknown.
  assert.equal(ds.deliveryStateAfter({ state: "delivered", notice: "none", hoursSinceAccepted: 999 }).state, "delivered");
  // A COMPLAINT OUTRANKS A BOUNCE. Both can arrive for one message — a mailbox
  // that reported it as spam may later be closed — and the complaint is the
  // fact that decides what to do about the sending domain.
  assert.equal(ds.deliveryStateAfter({ state: "bounced", notice: "complaint", hoursSinceAccepted: 10 }).state, "complained");
  assert.equal(ds.deliveryStateAfter({ state: "complained", notice: "bounce", hoursSinceAccepted: 10 }).state, "complained");
  assert.equal(ds.deliveryStateAfter({ state: "delivered", notice: "complaint", hoursSinceAccepted: 10 }).state, "complained",
    "somebody can report a message that demonstrably arrived — that is the normal case");
});

test("the report REFUSES to quote an arrival rate it cannot measure", () => {
  // 100 accepted, 3 bounced, nothing witnessed: the failure rate is real and
  // the arrival rate does not exist.
  const states = [
    ...Array(90).fill("unconfirmed"),
    ...Array(3).fill("bounced"),
    ...Array(2).fill("complained"),
    ...Array(5).fill("accepted"),
  ];
  const r = ds.arrivalReport(states);
  assert.equal(r.total, 100);
  assert.equal(r.bounced, 3);
  assert.equal(r.complained, 2);
  assert.equal(r.failureRate, 0.05, "failures are MEASURED — something came back and said so");
  assert.equal(r.arrivalRate, null, "arrival is not, and the report will not invent it");
  assert.equal(r.unknownShare, 0.95);
  assert.match(r.note, /NO KNOWN OUTCOME/);
  assert.match(r.note, /will not quote one/);
  assert.match(r.note, /MW_SEED_MAILBOXES/, "and it says what would make it answerable");

  // With every outcome known, it answers.
  const known = ds.arrivalReport([...Array(9).fill("delivered"), "bounced"]);
  assert.equal(known.arrivalRate, 0.9);
  assert.equal(known.unknownShare, 0);
  assert.match(known.note, /Every message has a known outcome/);

  // Nothing sent is not a zero rate.
  const none = ds.arrivalReport([]);
  assert.equal(none.arrivalRate, null);
  assert.equal(none.failureRate, null);
});

// ───────────────────────────────────── 4. the ledger joins a notice to a send

test("a notice is joined to the send by OUR OWN Message-ID", async () => {
  ledger.__resetSendLedger();
  const messageId = "<xyz.1@marketwaros.com>";
  await ledger.recordAttempt({
    to: "complainer@hotmail.com", subject: "Our winter brochure", providerId: "q1", node: "n1",
    ok: true, failure: "", detail: "", messageId, state: "accepted", at: AT,
  });
  // A second send to the SAME person, which is exactly what an address-only
  // join cannot tell apart.
  await ledger.recordAttempt({
    to: "complainer@hotmail.com", subject: "A different campaign", providerId: "q2", node: "n1",
    ok: true, failure: "", detail: "", messageId: "<other.2@marketwaros.com>", state: "accepted", at: AT,
  });

  const hit = await ledger.markNotice({ notice: "complaint", messageId, at: "2026-12-04T12:00:00.000Z" });
  assert.ok(hit, "the notice found its send");
  assert.equal(hit.messageId, messageId);
  assert.equal(hit.state, "complained");
  // AND THE OTHER CAMPAIGN IS UNTOUCHED, which is the reason the id is recorded.
  const other = (await ledger.recentSends(10)).find((r) => r.providerId === "q2");
  assert.equal(other.state, "accepted");

  // A notice for a send this ledger does not hold is not an error and does not
  // invent a row.
  assert.equal(await ledger.markNotice({ notice: "bounce", messageId: "<nothing@here>" }), null);

  // THE ID MUST WIN WHEN BOTH ARE GIVEN — which is exactly how the complaint
  // branch calls this, since a report carries both the quoted id and the
  // recipient. A mutation that preferred the address survived the first version
  // of this test because it only ever passed an id. With the address preferred,
  // a complaint about January's campaign would be recorded against March's.
  ledger.__resetSendLedger();
  await ledger.recordAttempt({
    to: "both@hotmail.com", subject: "the one complained about", providerId: "old", node: "n",
    ok: true, failure: "", detail: "", messageId: "<old.1@marketwaros.com>", state: "accepted", at: AT,
  });
  await ledger.recordAttempt({
    to: "both@hotmail.com", subject: "a later campaign", providerId: "new", node: "n",
    ok: true, failure: "", detail: "", messageId: "<new.2@marketwaros.com>", state: "accepted",
    at: "2026-12-04T11:00:00.000Z",
  });
  const byId = await ledger.markNotice({
    notice: "complaint",
    messageId: "<old.1@marketwaros.com>",
    to: "both@hotmail.com",
    at: "2026-12-04T12:00:00.000Z",
  });
  assert.equal(byId.providerId, "old", "the quoted id decides, not the address");
  const later = (await ledger.recentSends(10)).find((r) => r.providerId === "new");
  assert.equal(later.state, "accepted", "the later campaign keeps its own outcome");
});

test("the address is a declared FALLBACK when no id was quoted", async () => {
  ledger.__resetSendLedger();
  await ledger.recordAttempt({
    to: "Someone@Example.com", subject: "s", providerId: "q", node: "n",
    ok: true, failure: "", detail: "", state: "accepted", at: AT,
  });
  const hit = await ledger.markNotice({ notice: "bounce", to: "someone@example.com", at: AT });
  assert.ok(hit, "a DSN that quotes nothing still reaches its send");
  assert.equal(hit.state, "bounced");
});

test("stale rows settle to unconfirmed — a change of WORD, which is the point", async () => {
  ledger.__resetSendLedger();
  await ledger.recordAttempt({
    to: "a@b.com", subject: "s", providerId: "q", node: "n",
    ok: true, failure: "", detail: "", state: "accepted", at: "2026-12-01T00:00:00.000Z",
  });
  await ledger.recordAttempt({
    to: "c@d.com", subject: "s", providerId: "q2", node: "n",
    ok: true, failure: "", detail: "", state: "accepted", at: "2026-12-04T09:00:00.000Z",
  });
  const changed = await ledger.settleStale("2026-12-04T10:00:00.000Z");
  assert.equal(changed, 1, "only the one past the window");
  const rows = await ledger.recentSends(10);
  assert.equal(rows.find((r) => r.to === "a@b.com").state, "unconfirmed");
  assert.equal(rows.find((r) => r.to === "c@d.com").state, "accepted");
});

test("a stored row cannot claim a delivery nothing witnessed", () => {
  const poisoned = ledger.attemptFromStored({
    to: "a@b.com", at: AT, ok: true, state: "delivered-obviously", messageId: "<x@y>",
  });
  assert.equal(poisoned.state, undefined, "an invented state is dropped, not carried through");
  assert.equal(poisoned.messageId, "<x@y>");
  const good = ledger.attemptFromStored({ to: "a@b.com", at: AT, ok: true, state: "bounced" });
  assert.equal(good.state, "bounced");
});

test("the Message-ID is minted where it can be recorded", async () => {
  const email = await import("../src/backend/email.ts");
  // DETERMINISTIC GIVEN THE CLOCK, which is what lets the caller mint it, write
  // it to the ledger, and hand the same value to the wire. It used to be minted
  // inside the message builder and discarded, so nothing could ever be joined
  // to it.
  const a = email.messageIdFor("x@y.com", "Subject", "marketwaros.com", 1764000000000);
  const b = email.messageIdFor("x@y.com", "Subject", "marketwaros.com", 1764000000000);
  assert.equal(a, b);
  assert.match(a, /^<[a-z0-9]+\.[a-z0-9]+@marketwaros\.com>$/);
  assert.notEqual(a, email.messageIdFor("x@y.com", "Subject", "marketwaros.com", 1764000000001));
  assert.notEqual(a, email.messageIdFor("other@y.com", "Subject", "marketwaros.com", 1764000000000));
  // No from-domain is not a broken id.
  assert.match(email.messageIdFor("x@y.com", "s", "", 1), /@marketwaros\.com>$/);
});

test("the two laws are single sentences, and they are quotable", () => {
  assert.match(ds.DELIVERY_LAW, /Accepted is not delivered/);
  assert.match(ds.DELIVERY_LAW, /positive evidence/);
  assert.match(arf.COMPLAINT_LAW, /never from prose/);
  assert.match(arf.COMPLAINT_LAW, /not-spam/);
});
