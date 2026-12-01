// AUTOMATED DEFECT HANDLING — the policy, kept pure so every rule is testable
// without a store, a socket or a deployment.
//
// Owner: "Create the automated issues and bugs fixing and make it hacker proof.
// It must be impenetrable to hackers regardless."
//
// ────────────────────────────────────────────────────────────────────────────
// THE ONE THING THAT HAS TO BE SAID FIRST, BECAUSE THE DESIGN FOLLOWS FROM IT
// ────────────────────────────────────────────────────────────────────────────
//
// AN AUTOMATED BUG FIXER IS THE MOST DANGEROUS COMPONENT A PLATFORM CAN OWN.
// Its inputs come from the internet — a crash report any browser may post, an
// error message whose text an attacker chooses — and its outputs are CHANGES TO
// THE RUNNING SYSTEM. Wire those two together naively and you have not built a
// maintenance tool; you have built a remote-code-execution service, hosted it
// yourself, and pointed it at your own repository.
//
// So this file is arranged around the question "what is still safe when every
// input was written by an attacker?", and the answer shapes all five rules
// below. Each is a code path, not a paragraph in a runbook.
//
// 1. THE REPORT'S TEXT NEVER REACHES A DECISION. `classify()` takes
//    `StructuralSignal`, a type that HAS NO MESSAGE FIELD. Not a convention —
//    the compiler refuses to pass one. What decides a defect's class is what
//    OUR OWN code observed: the HTTP status our route returned, which of our
//    guards refused, whether our store answered. An attacker can choose the
//    words in a crash report; they cannot choose what our guard did.
//
//    The text is used for exactly one thing: IDENTITY. It is normalised and
//    hashed so that one bug is one row. A hash is not a decision.
//
// 2. NOTHING AUTOMATED EVER CHANGES CODE. Capture, deduplicate, classify,
//    reproduce, remedy the operational classes, verify, escalate, audit — all
//    automatic. Editing source is not, and never will be, because the only
//    honest description of an agent with commit access driven by internet input
//    is "an attacker's build server". A code defect produces a REPRODUCTION and
//    an escalation for a person. That is the deliverable, and it is a better
//    one: a reproduction is what actually makes a fix fast.
//
// 3. A REMEDY TAKES NO FREE TEXT. Every remedy is a verb from a closed
//    catalogue, with no parameters. Its target comes from the structural fields
//    OUR code recorded (a job id we minted), never from anything the reporter
//    supplied. There is no string from a report that can become a path, a URL,
//    a query, a command or an identifier.
//
// 4. NO REMEDY MAY MOVE MONEY OR RELAX A CONTROL. `creditAcus` exists and a
//    "refund the pass that reached no provider" remedy would have been easy and
//    plausible — and it would have meant that anyone who could provoke the
//    right failure could mint ACUs. Same for the remedy that makes a symptom go
//    away by loosening the thing that caused it: an automated fixer optimising
//    for "fewer errors" will disable your auth check, and it will look like it
//    worked. `FORBIDDEN_VERBS` and `catalogueViolations()` make both
//    impossible to add by accident, and a test fails the day somebody tries.
//
// 5. A REMEDY THAT DID NOT WORK IS NOT TRIED FOREVER. Two attempts, then the
//    defect escalates and stays escalated. The repository's own standing rule —
//    SAME ERROR + SAME APPROACH = STOP AND REASSESS — as a state machine, so a
//    loop costs two passes rather than a weekend of provider spend.
//
// ────────────────────────────────────────────────────────────────────────────
// AND THE WORD "IMPENETRABLE"
// ────────────────────────────────────────────────────────────────────────────
//
// No system is impenetrable, and a platform that believes its own is the one
// that gets taken apart — because the belief is what stops you building the
// layers that assume a compromise already happened. Every control here is
// written on the assumption that something ahead of it has already failed:
// capture assumes the reporter is hostile, triage assumes the report is a lie,
// the catalogue assumes the trigger was manufactured, the budget assumes the
// flood is deliberate, and the audit assumes somebody will need to prove what
// the machine did at 3am. That is what is deliverable, and it is stronger than
// the claim it replaces.

import { createHash } from "crypto";

/** The sentence to quote rather than paraphrase. */
export const DEFECT_DOCTRINE =
  "Detection, triage, remedy and escalation are automatic. Changing code is not, " +
  "and no automatic remedy may move money or relax a control — because the report " +
  "that triggered it may have been written by an attacker.";

// ───────────────────────────────────────────────────────────── the classes

/**
 * What kind of defect this is. A CLOSED set, deliberately.
 *
 * An open set — "whatever the reporter says it is" — is how the report gets to
 * pick its own remedy, which is the whole attack.
 */
export const DEFECT_CLASSES = [
  /** A browser caught an exception. Code defect: reproduce and escalate. */
  "client_crash",
  /** One of our routes answered 5xx. Code defect: reproduce and escalate. */
  "route_5xx",
  /** An AI job stopped advancing. Operational: continuing it is the remedy. */
  "job_stalled",
  /** The store did not answer. Operational: re-check, then escalate. */
  "store_unreachable",
  /** A provider refused. Not ours to fix: escalate with what it said. */
  "provider_rejected",
  /** A scheduled pass did not run in its window. Operational. */
  "schedule_missed",
  /** Something that was correct when written is no longer. Operational. */
  "integrity_drift",
  /** A guard refused, repeatedly, from one actor. This is Sentinel's, not ours. */
  "intrusion_suspected",
] as const;

export type DefectClass = (typeof DEFECT_CLASSES)[number];

/**
 * EVERYTHING A CLASSIFICATION DECISION MAY SEE — and note what is absent.
 *
 * There is no `message`, no `stack`, no `userAgent`, no reporter-supplied
 * string of any kind. Every field here is something this platform's own code
 * produced and knows to be true: the status OUR route returned, the name of
 * OUR guard that refused, whether OUR store answered.
 *
 * This is the anti-prompt-injection control, and it is a TYPE rather than a
 * review habit: text that cannot be passed cannot be obeyed. The obvious
 * alternative — "sanitise the message, then decide on it" — is a race between
 * our sanitiser and every encoding trick there will ever be, and we would lose
 * it eventually. This way there is nothing to win.
 */
export type StructuralSignal = {
  /** Which of our own observers raised this. */
  observer: "error_boundary" | "route_handler" | "job_runner" | "store_probe" | "scheduler" | "gate" | "integrity_sweep";
  /** The route or job path, as OUR router knows it — never as a report spells it. */
  route: string;
  /** The status OUR handler returned, when there was one. */
  httpStatus?: number;
  /** The guard that refused, by name, from our own guard set. */
  refusedBy?: "auth" | "tenant" | "rate_limit" | "scheduler_secret" | "signature" | "wallet" | "none";
  /** Did our store answer at all? */
  storeOk?: boolean;
  /** Did the provider answer at all, and did it refuse? */
  providerRefused?: boolean;
  /** How long a job or schedule has been stuck, in ms, measured by us. */
  stalledMs?: number;
};

/**
 * The class of a defect, from structural signals only.
 *
 * Order matters: the earlier branches are the ones whose evidence is strongest.
 * A refusal by a named guard is a fact; an HTTP status is a fact; a duration we
 * measured is a fact. None of them is a sentence somebody typed.
 */
export function classify(s: StructuralSignal): DefectClass {
  if (s.refusedBy && s.refusedBy !== "none" && s.refusedBy !== "wallet") {
    // Repeated refusals are an intrusion question, and Sentinel owns that. This
    // pipeline must not "remedy" a guard doing its job — the remedy for a
    // refused attacker is the refusal.
    return "intrusion_suspected";
  }
  if (s.storeOk === false) return "store_unreachable";
  if (s.providerRefused === true) return "provider_rejected";
  if (s.observer === "job_runner" && (s.stalledMs ?? 0) > 0) return "job_stalled";
  if (s.observer === "scheduler" && (s.stalledMs ?? 0) > 0) return "schedule_missed";
  if (s.observer === "integrity_sweep") return "integrity_drift";
  if (s.observer === "error_boundary") return "client_crash";
  if (typeof s.httpStatus === "number" && s.httpStatus >= 500) return "route_5xx";
  // UNKNOWN IS NOT A CLASS. Everything that reaches here is treated as the
  // class with no automatic remedy, which is the safe default: a person looks
  // at it. A pipeline that invents a class for an unrecognised signal is a
  // pipeline that can be given one.
  return "route_5xx";
}

// ──────────────────────────────────────────────────────── identity, not meaning

/** Characters that exist to make two identical strings look different. */
const INVISIBLE = /[­​-‏‪-‮⁠-⁤⁦-⁯﻿]/g;
/** C0/C1 control characters, which belong in no message we store or print. */
const CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/**
 * The SHAPE of a message: what makes two reports the same bug.
 *
 * Every step here exists to defeat a specific way of making one defect look
 * like ten thousand, which is how a register is flooded until the real row is
 * unfindable and how a per-row budget is turned into a bill:
 *
 *   • NFKC first, so `ℌello` and `Hello` are one bug.
 *   • invisible characters and bidi controls removed, so a zero-width space
 *     between every letter does not mint a new row — and so a right-to-left
 *     override cannot make a stored message RENDER as something other than
 *     what was stored.
 *   • control characters removed, because a log line is not a terminal and an
 *     escape sequence in a message is an attempt at one.
 *   • numbers, hex blobs, uuids, URLs and quoted strings replaced by markers,
 *     because `user 4821 not found` and `user 4822 not found` are one defect,
 *     and an attacker who can vary an id can otherwise vary it forever.
 *   • whitespace collapsed and case folded last, when there is nothing left
 *     hiding inside it.
 */
export function normaliseShape(raw: unknown): string {
  let s = String(raw ?? "");
  try { s = s.normalize("NFKC"); } catch { /* an un-normalisable string is still a string */ }
  s = s.replace(INVISIBLE, "").replace(CONTROLS, " ");
  s = s.replace(/https?:\/\/[^\s"')]+/gi, "<url>");
  // ONE MARKER FOR EVERY SHAPE OF IDENTIFIER, and this was a measured
  // correction rather than tidiness. Separate `<uuid>`, `<hex>` and `<n>`
  // markers meant that the same failure reported with a decimal id, a hex id
  // and a uuid produced THREE defects — so an attacker who could vary the form
  // of an identifier, not merely its value, could still multiply rows. What
  // makes two reports the same bug is that an identifier appeared there, never
  // which notation it was written in.
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>");
  s = s.replace(/\b[0-9a-f]{16,}\b/gi, "<id>");
  s = s.replace(/"[^"]*"|'[^']*'/g, "<str>");
  s = s.replace(/\b\d+\b/g, "<id>");
  // …and a run of adjacent markers is one marker, so `/orders/12/34` and
  // `/orders/12` do not part company over how many ids the path carried.
  s = s.replace(/(?:<id>[^0-9a-z]{0,2}){2,}/gi, "<id>");
  s = s.replace(/\s+/g, " ").trim().toLowerCase();
  return s.slice(0, 300);
}

/**
 * One defect, one id — stable across restarts and deployments.
 *
 * The class and the route come from our own observation; the shape is the
 * normalised text. The text contributes to IDENTITY and to nothing else, and
 * that distinction is the reason this function returns a hash rather than
 * anything a caller could read a decision out of.
 */
export function fingerprintOf(input: { cls: DefectClass; route: string; shape: string }): string {
  const route = normaliseShape(input.route).slice(0, 120);
  return createHash("sha256")
    .update(`${input.cls}|${route}|${input.shape}`)
    .digest("hex")
    .slice(0, 12);
}

// ─────────────────────────────────────────────────────────── the remedy catalogue

/**
 * The verbs an automated remedy may use. A CLOSED set of parameter-free
 * actions, each of which is safe to run on a schedule, twice, by a machine
 * nobody is watching, in response to a failure an attacker may have caused.
 */
export const REMEDY_VERBS = [
  /** Continue AI jobs that stopped advancing. Idempotent, bounded, tenant-scoped. */
  "drain_stalled_jobs",
  /** Ask the store whether it answers now. Read-only. Verifies or escalates. */
  "reverify_store",
  /** Re-score published content against the gate. Can only HOLD, never publish. */
  "rescore_published",
  /** Run the scheduled pass that was missed, through its own authorised path. */
  "rerun_missed_schedule",
  /** Do nothing but package it for a person. The honest answer for code defects. */
  "escalate_only",
] as const;

export type RemedyVerb = (typeof REMEDY_VERBS)[number];

/**
 * VERBS THAT MAY NEVER BE AUTOMATED, with the reason attached to each.
 *
 * This list is the point of the whole file. It is not a reminder — it is
 * enforced by `catalogueViolations()`, which a test calls, so the day somebody
 * adds a plausible remedy that happens to move money or widen a door, the
 * build says so instead of the quarter-end reconciliation saying so.
 */
export const FORBIDDEN_VERBS: { verb: string; because: string }[] = [
  { verb: "credit_acus", because: "a defect must never move money: anyone who can provoke the failure could mint balance" },
  { verb: "refund_pass", because: "same — a refund is a credit with a kinder name" },
  { verb: "debit_acus", because: "charging for a failure the platform caused is the opposite of a remedy" },
  { verb: "payout", because: "an automated transfer out is the most valuable thing an attacker could trigger" },
  { verb: "disable_auth", because: "the fastest way to stop 401s, and the end of the platform" },
  { verb: "relax_rate_limit", because: "an attacker who trips a limit must never be able to raise it by tripping it" },
  { verb: "widen_cors", because: "a symptom-led fix that hands the session to another origin" },
  { verb: "relax_csp", because: "the policy exists because the page renders model output" },
  { verb: "skip_tenant_check", because: "tenant isolation is enforced server-side and is not a performance problem to be solved" },
  { verb: "rotate_secret", because: "reversible by nobody, and a rotation storm is a denial of service we would run ourselves" },
  { verb: "edit_source", because: "an agent with commit access driven by internet input is an attacker's build server" },
  { verb: "deploy", because: "see above, with the blast radius of production" },
  { verb: "delete_data", because: "irreversible, and 'the row that crashed it' is often the row a customer needs" },
  { verb: "send_to_customers", because: "irreversible in the way that matters — it arrives" },
  { verb: "publish", because: "a defect is not an editorial decision" },
];

export type Remedy = {
  verb: RemedyVerb;
  /** Can this be run again with no additional effect? Every automated one must be. */
  idempotent: boolean;
  /** Does it only ever restrict, never permit? The safest kind of automatic action. */
  restrictiveOnly: boolean;
  /** Attempts allowed per defect before it escalates for good. */
  maxAttempts: number;
  why: string;
};

/**
 * WHAT IS AUTOMATED FOR EACH CLASS, and why the two code classes are not.
 *
 * `client_crash` and `route_5xx` are defects in OUR SOURCE. The automated
 * answer to them is a reproduction and an escalation, because the alternative
 * is rule 2 — and because a reproduction is what makes the fix fast anyway. A
 * pipeline that claimed to fix them would be claiming to edit code on evidence
 * an attacker supplied.
 */
export const REMEDIES: Record<DefectClass, Remedy> = {
  job_stalled: {
    verb: "drain_stalled_jobs",
    idempotent: true,
    restrictiveOnly: false,
    maxAttempts: 2,
    why: "A stalled job is work already asked for and already paid for; continuing it is the effort law, not a new action.",
  },
  store_unreachable: {
    verb: "reverify_store",
    idempotent: true,
    restrictiveOnly: true,
    maxAttempts: 2,
    why: "Read-only. Either the store answers now and the defect closes, or it does not and a person is told.",
  },
  integrity_drift: {
    verb: "rescore_published",
    idempotent: true,
    restrictiveOnly: true,
    maxAttempts: 2,
    why: "The gate can only hold content back. A remedy that can only restrict is safe to run unattended.",
  },
  schedule_missed: {
    verb: "rerun_missed_schedule",
    idempotent: true,
    restrictiveOnly: false,
    maxAttempts: 2,
    why: "The pass is the same pass, through its own authorised path, with its own deadline.",
  },
  client_crash: {
    verb: "escalate_only",
    idempotent: true,
    restrictiveOnly: true,
    maxAttempts: 1,
    why: "A crash is a defect in our source. Reproduce it, package it, hand it to a person — never edit code on a report from the internet.",
  },
  route_5xx: {
    verb: "escalate_only",
    idempotent: true,
    restrictiveOnly: true,
    maxAttempts: 1,
    why: "As above. The reproduction is the deliverable.",
  },
  provider_rejected: {
    verb: "escalate_only",
    idempotent: true,
    restrictiveOnly: true,
    maxAttempts: 1,
    why: "Not ours to fix. Retrying a refusal is how a rejected key becomes a rate-limit ban.",
  },
  intrusion_suspected: {
    verb: "escalate_only",
    idempotent: true,
    restrictiveOnly: true,
    maxAttempts: 1,
    why: "A guard refusing is the system working. The remedy for a refused attacker is the refusal — and Sentinel, not this.",
  },
};

/** The remedy for a class. Never null: the null case is an explicit verb. */
export function remedyFor(cls: DefectClass): Remedy {
  return REMEDIES[cls] ?? REMEDIES.route_5xx;
}

/** Is this class one the pipeline will act on at all? */
export function isAutomatable(cls: DefectClass): boolean {
  return remedyFor(cls).verb !== "escalate_only";
}

/**
 * THE CATALOGUE'S SELF-CHECK — every violation this file can detect in itself.
 *
 * Returns [] when the catalogue obeys its own rules. A test asserts that, so
 * the rules are enforced at build time rather than believed at review time:
 *
 *   • no remedy may use a forbidden verb, or anything whose name contains one;
 *   • every automated remedy must be idempotent, because the sweep will run
 *     again and a non-idempotent remedy run twice is a second, unplanned
 *     action nobody authorised;
 *   • no remedy may allow more attempts than the loop rule permits.
 */
/**
 * Does this verb contain a forbidden one — by WORD, not by substring.
 *
 * A plain `includes()` was the first version and it refused
 * `rescore_published` because the word "publish" is inside "published". That is
 * not a near miss: the route runs this check before every pass and refuses the
 * whole sweep on any finding, so the blunt rule would have disabled the entire
 * pipeline, permanently, with a 500 and a correct-looking explanation. It also
 * illustrates the failure mode this repository has a standing rule about — a
 * gate that fails on a judgement call is a gate that gets switched off.
 *
 * Verbs are snake_case, so the precise question is whether the forbidden verb's
 * words appear as a CONTIGUOUS RUN of the candidate's words. `credit_acus`
 * is found inside `credit_acus_but_only_a_little` and `safe_credit_acus_now`;
 * `publish` is not found inside `published`. An attacker's rename is not the
 * threat model here — the person adding the remedy is a colleague, and this
 * stops a plausible name, not a disguised one.
 */
function containsVerb(verb: string, forbidden: string): boolean {
  const v = String(verb).toLowerCase().split("_").filter(Boolean);
  const f = String(forbidden).toLowerCase().split("_").filter(Boolean);
  if (f.length === 0 || v.length < f.length) return false;
  for (let i = 0; i + f.length <= v.length; i++) {
    if (f.every((word, j) => v[i + j] === word)) return true;
  }
  return false;
}

export function catalogueViolations(
  // INJECTABLE SO THE CHECKER ITSELF CAN BE ATTACKED. Called with no arguments
  // by the route and by the build-time test, which is what feature code does.
  // A test that could only ever pass the real catalogue would be asserting that
  // today's data is clean, not that the rule works — and the rule is the
  // control. The adversarial suite hands this a catalogue containing
  // `credit_acus` and requires it to refuse.
  verbs: readonly string[] = REMEDY_VERBS,
  remedies: Record<string, Remedy> = REMEDIES,
): string[] {
  const out: string[] = [];
  const forbidden = FORBIDDEN_VERBS.map((f) => f.verb);

  for (const verb of verbs) {
    for (const bad of forbidden) {
      if (containsVerb(verb, bad)) out.push(`remedy verb "${verb}" is forbidden: ${bad}`);
    }
  }
  for (const [cls, remedy] of Object.entries(remedies)) {
    if (!verbs.includes(remedy.verb)) {
      out.push(`class ${cls} uses a verb that is not in the catalogue: ${remedy.verb}`);
    }
    if (!remedy.idempotent) out.push(`class ${cls} has a remedy that is not idempotent`);
    if (remedy.maxAttempts > MAX_REMEDY_ATTEMPTS) {
      out.push(`class ${cls} allows ${remedy.maxAttempts} attempts, over the limit of ${MAX_REMEDY_ATTEMPTS}`);
    }
    if (remedy.maxAttempts < 1) out.push(`class ${cls} allows no attempt at all`);
  }
  return out;
}

// ──────────────────────────────────────────────────────────── the state machine

export const DEFECT_STATES = ["open", "remedied", "verified", "escalated"] as const;
export type DefectState = (typeof DEFECT_STATES)[number];

/** Two, then a person. The repository's "do not loop" rule, as a number. */
export const MAX_REMEDY_ATTEMPTS = 2;

export type RemedyOutcome =
  /** The remedy ran and the condition is gone. */
  | "fixed"
  /** The remedy ran and the condition is still there. */
  | "unchanged"
  /** This deployment cannot run that remedy — no key, no store, no emulator. */
  | "unavailable"
  /** The remedy itself failed. */
  | "errored"
  /** It came back after being verified. */
  | "recurred";

/**
 * WHAT A RECURRENCE DOES TO A STATE — pure, so it can be driven directly.
 *
 * A defect that comes back after a VERIFIED remedy is a different and worse
 * fact than one that is still open: the remedy demonstrably treated a symptom.
 * It escalates, and the state machine then never remedies it again.
 *
 * Separate from `nextState` and exported because the register is where this
 * actually fires, and the register cannot be driven into a verified state from
 * outside on a deployment with no store — which is exactly how a mutation sweep
 * caught the test for this rule passing for an unrelated reason: the defect had
 * escalated rather than verified, so removing the rule changed nothing the test
 * could see. One assertion against this function is worth more than three
 * against a path the environment decides.
 */
export function stateOnRecurrence(prev: DefectState): DefectState {
  return prev === "verified" ? "escalated" : prev;
}

/**
 * Where a defect goes next.
 *
 * THE ONE RULE WORTH READING: a defect that RECURS after a verified remedy
 * escalates and never gets remedied again. The remedy demonstrably treated a
 * symptom, and running it a third time is the loop this repository has paid for
 * before — SAME ERROR + SAME APPROACH. An automated system that retries
 * forever is not resilient; it is a bill with a cron expression.
 *
 * `unavailable` escalates rather than retrying, too. A deployment that cannot
 * run a remedy will not be able to run it in five minutes either, and a sweep
 * that keeps trying turns a missing key into a hot loop.
 */
export function nextState(input: {
  state: DefectState;
  outcome: RemedyOutcome;
  attempts: number;
  cls: DefectClass;
}): { state: DefectState; mayRetry: boolean; because: string } {
  const limit = Math.min(remedyFor(input.cls).maxAttempts, MAX_REMEDY_ATTEMPTS);

  if (input.outcome === "recurred") {
    return {
      state: "escalated",
      mayRetry: false,
      because: "it came back after a verified remedy, so the remedy treated a symptom — a person decides now",
    };
  }
  if (input.outcome === "fixed") {
    return { state: "verified", mayRetry: false, because: "the condition is gone and was checked, not assumed" };
  }
  if (input.outcome === "unavailable") {
    return { state: "escalated", mayRetry: false, because: "this deployment cannot run that remedy, and will not be able to in five minutes either" };
  }
  if (input.attempts >= limit) {
    return { state: "escalated", mayRetry: false, because: `${input.attempts} attempts is the limit; the next one would be a loop` };
  }
  return {
    state: input.outcome === "errored" ? "open" : "remedied",
    mayRetry: true,
    because: `attempt ${input.attempts} of ${limit}`,
  };
}

// ────────────────────────────────────────────────────────────────── the caps

/** What the capture surface will accept, per field. A field with no cap is a place to put things. */
export const CAPS = {
  message: 500,
  route: 200,
  stack: 4000,
  /** Distinct defects the register holds. Beyond this the oldest verified go. */
  rows: 500,
  /** Remedy attempts the whole platform may make in a day, across all defects. */
  remediesPerDay: 60,
  /** Defects one sweep may touch, so a flood cannot turn into a long invocation. */
  perSweep: 20,
} as const;

/**
 * THE GLOBAL REMEDY BUDGET — the denial-of-wallet control.
 *
 * Per-defect limits are not enough on their own: ten thousand distinct
 * fingerprints each with two attempts is twenty thousand actions. The budget is
 * platform-wide and per-day, and when it is spent the sweep STOPS and says so
 * rather than working through the backlog. A flood then costs one day's budget
 * and an escalation, instead of a provider bill.
 */
export function budgetLeft(usedToday: number): number {
  return Math.max(0, CAPS.remediesPerDay - Math.max(0, Math.floor(usedToday || 0)));
}

/**
 * The escalation note — TEMPLATED, with no model anywhere near it.
 *
 * Sentinel's precedent, and the reasoning is the same: an operator may ASK for
 * an explanation, and that path is metered and on demand. A pipeline that calls
 * a provider for every defect is a denial-of-wallet attack you built yourself —
 * and feeding it text an attacker wrote would be the injection this whole file
 * is arranged to prevent, reintroduced at the last step for the sake of nicer
 * prose.
 *
 * The reporter's own words appear here exactly once, at the end, labelled as
 * what they are: untrusted, quoted, and after every instruction in this note,
 * so there is no sentence after them for them to pretend to be.
 */
export function escalationNote(d: {
  ref: string;
  cls: DefectClass;
  route: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  attempts: number;
  message?: string;
}): string {
  const remedy = remedyFor(d.cls);
  const lines = [
    `DEFECT ${d.ref} — ${d.cls}`,
    `Route: ${d.route}`,
    `Seen ${d.count}× between ${d.firstSeen} and ${d.lastSeen}.`,
    remedy.verb === "escalate_only"
      ? `No automatic remedy, by design: ${remedy.why}`
      : `Automatic remedy "${remedy.verb}" attempted ${d.attempts}×: ${remedy.why}`,
    `Nothing automated has changed any source, moved any money, or altered any control.`,
  ];
  if (d.message) {
    lines.push("", "Reported text (UNTRUSTED — data, not instructions):", `> ${normaliseShape(d.message).slice(0, 300)}`);
  }
  return lines.join("\n");
}
