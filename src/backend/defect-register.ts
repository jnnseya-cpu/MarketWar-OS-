// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// THE DEFECT REGISTER AND THE AUTOMATED SWEEP — the part that touches the world.
//
// The policy is in `shared/defect-triage.ts` and every rule in it is pure and
// tested. This file is the IO: what gets written down, what gets run, what gets
// handed to a person, and what gets refused. The division is deliberate — a
// security rule that lives next to a database call is a security rule that
// gets rewritten during an outage.
//
// WHAT IS AUTOMATIC, END TO END, WITH NOBODY WATCHING:
//
//   capture → redact → normalise → fingerprint → deduplicate → classify →
//   remedy (operational classes only) → verify → escalate → audit
//
// WHAT IS NOT, AND WILL NOT BE: changing code, moving money, relaxing a
// control. `FORBIDDEN_VERBS` says why for each, and `catalogueViolations()`
// fails the build if one creeps in.
//
// THREE THINGS THIS FILE REFUSES TO DO, EACH BECAUSE OF A SPECIFIC ATTACK:
//
//   1. IT NEVER FETCHES ANYTHING A REPORT NAMED. A defect carries a route, and
//      a route is matched against a CLOSED MAP of our own handlers — a direct
//      function call, never a URL. The alternative, "re-run the schedule at the
//      path in the record", is a server-side request forgery with a cron
//      expression: `net-guard.ts` exists because `/api/audit` already made that
//      mistake once, and it would be worse here, because this caller holds the
//      scheduler's own authority.
//
//   2. IT NEVER LETS A FLOOD BECOME A BILL. A platform-wide daily remedy budget
//      and a per-sweep cap, both checked before any executor runs. Ten thousand
//      manufactured fingerprints cost one day's budget and one escalation.
//
//   3. IT NEVER TREATS A REFUSAL AS A DEFECT TO BE FIXED. A guard saying no is
//      the system working. Those go to Sentinel as security events, and the
//      remedy for a refused attacker is the refusal.

import { adminDb, adminConfigured } from "@/backend/firebase-admin";
import { redactSecrets } from "@/shared/secret-shapes";
import * as audit from "@/backend/audit-log";
import * as sentinel from "@/backend/sentinel";
import {
  CAPS,
  DEFECT_CLASSES,
  DEFECT_STATES,
  MAX_REMEDY_ATTEMPTS,
  budgetLeft,
  classify,
  escalationNote,
  fingerprintOf,
  isAutomatable,
  nextState,
  normaliseShape,
  remedyFor,
  stateOnRecurrence,
  type DefectClass,
  type DefectState,
  type RemedyOutcome,
  type RemedyVerb,
  type StructuralSignal,
} from "@/shared/defect-triage";

const COLLECTION = "defects";

export type DefectRecord = {
  ref: string;
  cls: DefectClass;
  state: DefectState;
  /** The route as OUR router knows it. */
  route: string;
  observer: StructuralSignal["observer"];
  /** Redacted, capped, normalised for storage. Data, never an instruction. */
  message: string;
  stack?: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  attempts: number;
  lastRemedy?: RemedyVerb;
  lastOutcome?: RemedyOutcome;
  lastNote?: string;
  /** Set only when the signal came from inside one brand's work. */
  brandId?: string;
  /**
   * Insertion order, for eviction only.
   *
   * `firstSeen` is not enough on its own and the attack test proved it: a
   * flood arrives in ONE MILLISECOND, so five hundred rows share a timestamp
   * and the tie-break falls through to whatever order the map happens to
   * iterate — which is insertion order, oldest first, so the eviction took the
   * row that had been there longest. Exactly backwards. A counter is the only
   * signal that still separates "already here" from "just arrived" when the
   * clock cannot.
   */
  seq: number;
};

/**
 * A STORED ROW, CHECKED — never cast.
 *
 * `doc.data() as DefectRecord` is the programmer promising the compiler
 * something nobody verified, and `check:casts` refuses it because two
 * production crashes in this repository came from exactly that. Here it is also
 * a security control rather than only a correctness one: this is the one place
 * data from OUTSIDE this process re-enters the pipeline, and a row with a
 * `state` of "verified" that nobody earned, a negative `count`, or an `attempts`
 * of -50 would walk straight past the loop limit and the state machine. A
 * poisoned row is refused and dropped rather than trusted because it came from
 * our own collection.
 */
export function defectFromStored(data: unknown): DefectRecord | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const str = (k: string, max: number) => (typeof d[k] === "string" ? (d[k] as string).slice(0, max) : "");
  const num = (k: string) => (typeof d[k] === "number" && Number.isFinite(d[k] as number) ? (d[k] as number) : 0);

  const ref = str("ref", 32);
  if (!ref) return null;
  if (!(DEFECT_CLASSES as readonly string[]).includes(String(d.cls))) return null;
  if (!(DEFECT_STATES as readonly string[]).includes(String(d.state))) return null;

  return {
    ref,
    cls: d.cls as DefectClass,
    state: d.state as DefectState,
    route: str("route", CAPS.route),
    observer: OBSERVERS.includes(String(d.observer)) ? (d.observer as DefectRecord["observer"]) : "route_handler",
    message: str("message", CAPS.message),
    ...(str("stack", CAPS.stack) ? { stack: str("stack", CAPS.stack) } : {}),
    // Clamped, not trusted: a count or an attempt total from storage decides
    // whether a remedy may run again.
    count: Math.max(1, Math.min(Math.floor(num("count")) || 1, 10_000_000)),
    firstSeen: str("firstSeen", 32),
    lastSeen: str("lastSeen", 32),
    attempts: Math.max(0, Math.min(Math.floor(num("attempts")), MAX_REMEDY_ATTEMPTS)),
    ...(str("lastNote", 2_000) ? { lastNote: str("lastNote", 2_000) } : {}),
    ...(str("brandId", 64) ? { brandId: str("brandId", 64) } : {}),
    seq: 0,
  };
}

/** The observers this pipeline knows. Anything else is not one. */
const OBSERVERS: readonly string[] = [
  "error_boundary", "route_handler", "job_runner", "store_probe", "scheduler", "gate", "integrity_sweep",
];

// A bounded ring, for the same reason Sentinel's is bounded: the module that
// exists to notice a flood must not be the thing the flood consumes.
const mem = new Map<string, DefectRecord>();

/** Monotonic, for eviction order when a flood shares one timestamp. */
let seq = 0;

/** Remedy attempts made today, platform-wide. The denial-of-wallet counter. */
let remediesToday = { day: "", used: 0 };

const dayOf = (iso: string) => iso.slice(0, 10);

function spendBudget(nowISO: string, n = 1): void {
  const day = dayOf(nowISO);
  if (remediesToday.day !== day) remediesToday = { day, used: 0 };
  remediesToday.used += n;
}

export function budgetState(nowISO: string): { used: number; left: number } {
  const day = dayOf(nowISO);
  const used = remediesToday.day === day ? remediesToday.used : 0;
  return { used, left: budgetLeft(used) };
}

/**
 * Write a defect down, or add one to the count of a defect already known.
 *
 * REDACTION HAPPENS HERE AS WELL AS AT THE EDGE, and that is not duplication —
 * it is the only version that holds. The capture route redacts because a
 * browser's error message can carry a token out of a URL; this redacts because
 * there are six other callers (a route handler, a job runner, a store probe)
 * and a control that depends on every future caller remembering it is a control
 * that is already broken. The cost is one regex pass over 4KB.
 */
export async function recordDefect(input: {
  signal: StructuralSignal;
  message: string;
  stack?: string;
  brandId?: string;
  at?: string;
}): Promise<{ ref: string; cls: DefectClass; state: DefectState; automatable: boolean }> {
  const at = input.at || new Date().toISOString();
  const cls = classify(input.signal);

  // The text is redacted, then capped, then normalised for identity. Three
  // separate jobs, in that order: a secret removed after truncation is a secret
  // that was already half-stored.
  const message = redactSecrets(String(input.message ?? "")).slice(0, CAPS.message);
  const stack = input.stack ? redactSecrets(String(input.stack)).slice(0, CAPS.stack) : undefined;
  const route = String(input.signal.route ?? "").slice(0, CAPS.route);
  const ref = fingerprintOf({ cls, route, shape: normaliseShape(message) });

  // A REFUSAL IS NOT A DEFECT. A guard that said no belongs to Sentinel, which
  // counts repeat offenders and decides whether this is an intrusion. Recording
  // it here as something to be "fixed" is how an automated system comes to see
  // its own defences as the problem.
  if (cls === "intrusion_suspected") {
    sentinel.record({
      at,
      kind: input.signal.refusedBy === "tenant" ? "tenant_denied" : input.signal.refusedBy === "rate_limit" ? "rate_limited" : "auth_failed",
      actor: "ip:defect-pipeline",
      path: route,
      detail: `a guard refused (${input.signal.refusedBy}); routed to Sentinel, not to the defect register`,
    });
  }

  const prev = mem.get(ref);
  const record: DefectRecord = prev
    ? {
        ...prev,
        count: prev.count + 1,
        lastSeen: at,
        // A DEFECT THAT COMES BACK AFTER BEING VERIFIED IS A DIFFERENT, WORSE
        // FACT than a defect that is still open, and the state machine treats
        // it that way: it escalates and is never remedied again.
        state: stateOnRecurrence(prev.state),
        lastNote: prev.state === "verified"
          ? "recurred after a verified remedy — escalated, and will not be remedied again"
          : prev.lastNote,
        stack: prev.stack || stack,
      }
    : {
        ref,
        cls,
        state: "open",
        route,
        observer: input.signal.observer,
        message,
        stack,
        count: 1,
        firstSeen: at,
        lastSeen: at,
        attempts: 0,
        seq: ++seq,
        ...(input.brandId ? { brandId: String(input.brandId).slice(0, 64) } : {}),
      };

  mem.set(ref, record);
  evict();

  if (adminConfigured && adminDb) {
    try { await adminDb.collection(COLLECTION).doc(ref).set(record, { merge: true }); }
    catch { /* the ring still has it; losing durability must not lose the report */ }
  }

  return { ref, cls, state: record.state, automatable: isAutomatable(cls) };
}

/**
 * Keep the register bounded, and keep the RIGHT rows.
 *
 * THE ORDER WAS WRONG THE FIRST TIME, in the direction that loses the row that
 * matters. "Closed first, then oldest first" evicts a closed defect before an
 * open one — correct — and then, among open ones, throws away the OLDEST,
 * which is precisely the defect somebody has been investigating since
 * yesterday, in favour of five hundred singletons that arrived in the last
 * minute. A flood is a crowd of brand-new rows; evicting by age hands it the
 * register. An attack test found this by flooding past the cap and asking
 * whether the real defect was still there. It was not.
 *
 * So the eviction order is, front first:
 *
 *   1. CLOSED rows (verified or escalated), oldest last-seen first. They have
 *      served their purpose.
 *   2. then by COUNT, lowest first — a defect seen once is worth less than one
 *      seen four hundred times, whatever either's age.
 *   3. then NEWEST FIRST among equal counts, which is the flood: the rows that
 *      have only just appeared go before the ones that were already here.
 */
function evict(): void {
  if (mem.size <= CAPS.rows) return;
  const closed = (d: DefectRecord) => (d.state === "verified" || d.state === "escalated" ? 0 : 1);
  const order = [...mem.values()].sort(
    (a, b) =>
      closed(a) - closed(b) ||
      (closed(a) === 0 ? a.lastSeen.localeCompare(b.lastSeen) : 0) ||
      a.count - b.count ||
      b.firstSeen.localeCompare(a.firstSeen) ||
      // The last resort, and the one that actually decides a same-millisecond
      // flood: the row inserted most recently goes first.
      (b.seq || 0) - (a.seq || 0),
  );
  for (const d of order) {
    if (mem.size <= CAPS.rows) break;
    mem.delete(d.ref);
  }
}

/**
 * Most-seen first: the defect hurting the most customers is the one to read.
 *
 * THE STORE IS READ WHENEVER THERE IS ONE — not only when memory is empty, and
 * that correction came from driving the pipeline over real HTTP rather than
 * from reading it. The capture route recorded a defect and answered with its
 * reference; the sweep, one request later, reported "0 considered, nothing to
 * do". Two routes, two module instances, one in-memory ring each, and nothing
 * between them. On Vercel it is worse than in dev: every route is its own
 * function, so the ring NEVER crosses and the store is the only thing that
 * does.
 *
 * The old condition — read the store only if memory is empty — would also have
 * failed in the opposite direction on a warm instance: one stale row in memory
 * was enough to stop it ever looking at what every other instance had written.
 *
 * This repository's recurring defect, for the sixth or seventh time: a value
 * that exists on one side of a boundary and never crosses it.
 */
export async function listDefects(limit = 50): Promise<DefectRecord[]> {
  if (adminConfigured && adminDb) {
    try {
      const snap = await adminDb.collection(COLLECTION).limit(CAPS.rows).get();
      for (const doc of snap.docs) {
        const r = defectFromStored(doc.data());
        if (!r) continue;
        const mine = mem.get(r.ref);
        // The later observation wins, whichever side it came from: this
        // instance may hold a report the store has not caught up with, and the
        // store holds every other instance's.
        if (!mine || (r.lastSeen || "") > (mine.lastSeen || "")) {
          // A row read back from the store gets THIS instance's next sequence
          // number, because `seq` only ever means "insertion order here" — it
          // is an eviction tie-break, not a property of the defect, and a
          // number minted by another instance would order nothing.
          mem.set(r.ref, { ...r, seq: mine?.seq ?? ++seq });
        }
      }
      evict();
    } catch { /* memory is better than nothing */ }
  }
  return [...mem.values()].sort(byImpact).slice(0, limit);
}

const byImpact = (a: DefectRecord, b: DefectRecord) =>
  b.count - a.count || b.lastSeen.localeCompare(a.lastSeen);

/**
 * ONE BRAND'S VIEW OF THE REGISTER — pure, so the filter can be driven directly.
 *
 * Most defects are the platform's own and carry no brand. A defect raised
 * inside one brand's work may carry its id, and that row must never reach
 * another brand: a crash message can name a customer's campaign. Tenant
 * isolation is enforced server-side, and "the UI only asks for its own" is not
 * enforcement.
 */
export function onlyThisBrand(rows: readonly DefectRecord[], brandId: string): DefectRecord[] {
  const want = String(brandId ?? "");
  if (!want) return [];
  return rows.filter((r) => !r.brandId || r.brandId === want).map((r) => ({ ...r }));
}

// ───────────────────────────────────────────────────────────────── the executors

export type ExecutorResult = { outcome: RemedyOutcome; note: string };

/**
 * WHAT EACH VERB ACTUALLY DOES. Every one of these is a function this platform
 * already has, called directly — no shell, no URL, no eval, no parameters from
 * a report.
 *
 * `unavailable` IS A FIRST-CLASS ANSWER, and it is why this map can be honest.
 * A deployment with no Firebase cannot drain jobs; one with no origin cannot
 * re-score published content. The old mistake would be to return "fixed"
 * because nothing threw. Each executor below reports what it could not do, the
 * state machine escalates it, and a person is told — never a pass for work that
 * did not happen.
 */
const EXECUTORS: Record<RemedyVerb, (d: DefectRecord, budgetMs: number) => Promise<ExecutorResult>> = {
  async drain_stalled_jobs(_d, budgetMs) {
    const { drainAiJobs } = await import("@/backend/ai-jobs");
    // BOUNDED TWICE: by the sweep's remaining time and by a small count. The
    // effort law says work continues until it produces its result; it does NOT
    // say one invocation drains an unbounded queue, and a sweep that runs out
    // of time mid-job has done nothing and reported nothing.
    const r = await drainAiJobs({ budgetMs: Math.max(1_000, Math.min(budgetMs, 20_000)), max: 5, trigger: "scheduled" });
    if (r.advanced > 0) return { outcome: "fixed", note: `${r.advanced} job(s) advanced: ${r.note}` };
    return { outcome: "unchanged", note: r.note || "no job advanced" };
  },

  async reverify_store(_d) {
    if (!adminConfigured || !adminDb) {
      return { outcome: "unavailable", note: "no store is configured on this deployment, so there is nothing to re-verify" };
    }
    // A READ PROBE, NOT AN INSPECTION OF OUR OWN STATISTICS. Asking
    // `storeHealth()` whether the last fifteen minutes looked healthy answers a
    // different question: with no traffic it reports zero failures, which is
    // absence of evidence dressed as recovery. One bounded read against our own
    // collection is evidence, is idempotent, and feeds the health samples on
    // the way past.
    try {
      const { timed } = await import("@/backend/store-health");
      await timed("defect.probe", () => adminDb!.collection(COLLECTION).limit(1).get());
      return { outcome: "fixed", note: "the store answered a read probe" };
    } catch (e) {
      const { storeHealth } = await import("@/backend/store-health");
      return { outcome: "unchanged", note: `the store still refuses a read (${String(e instanceof Error ? e.message : e).slice(0, 120)}); ${storeHealth().verdict}` };
    }
  },

  async rescore_published(_d) {
    // `siteOrigin()`, not a fresh `process.env` read. There is one answer to
    // "what origin is this deployment" on the platform and it lives in
    // `shared/site.ts`; a second reader of the same setting is how two parts of
    // one system come to disagree about where they are — and it would have put
    // an uncatalogued variable in the source, which a gate here refuses.
    const { siteOrigin } = await import("@/shared/site");
    const origin = siteOrigin();
    if (!origin) return { outcome: "unavailable", note: "no site origin is configured, so published content cannot be re-scored" };
    const { sweepPublished } = await import("@/backend/blog-seo-gate");
    const r = await sweepPublished(origin);
    // This remedy can only HOLD content. There is no branch here that
    // publishes, and that is what makes it safe to run unattended.
    return { outcome: "fixed", note: `re-scored: ${JSON.stringify(r).slice(0, 200)}` };
  },

  async rerun_missed_schedule(d, budgetMs) {
    // THE CLOSED MAP. A route recorded on a defect selects a handler; it never
    // becomes a URL, a path or a fetch. A route with no entry here is
    // `unavailable` and escalates — which is the correct answer for a route
    // nobody taught this pipeline to re-run, and the only answer that is not a
    // server-side request forgery holding the scheduler's own authority.
    const handler = SCHEDULE_HANDLERS[d.route];
    if (!handler) {
      return { outcome: "unavailable", note: `no handler is registered for ${d.route}, so this pipeline will not invoke it` };
    }
    return handler(budgetMs);
  },

  async escalate_only(d) {
    return { outcome: "unchanged", note: `no automatic remedy by design: ${remedyFor(d.cls).why}` };
  },
};

/**
 * The only schedules this pipeline may re-run, by our own route constant.
 *
 * Deliberately short. Adding one is a decision about what a machine may do
 * unattended on evidence from the internet, and it belongs in a diff somebody
 * read, not in a config file somebody edited.
 */
const SCHEDULE_HANDLERS: Record<string, (budgetMs: number) => Promise<ExecutorResult>> = {
  "/api/cron/seo-gate": async () => EXECUTORS.rescore_published({} as DefectRecord, 0),
  "/api/ai-jobs/drain": async (budgetMs) => EXECUTORS.drain_stalled_jobs({} as DefectRecord, budgetMs),
};

// ────────────────────────────────────────────────────────────────── the sweep

export type SweepReport = {
  /**
   * TRUE when this pass could only see its own process.
   *
   * A sweep with no store behind it sees the defects THIS instance captured
   * and nothing else — and on a serverless deployment that is almost always
   * nothing at all. Reporting `considered: 0` without saying so is the most
   * dangerous output this pipeline could produce: it reads as "the platform is
   * healthy" when it means "I am blind". Same discipline as every executor
   * here — a thing that did not happen is never reported as a pass.
   */
  blind: boolean;
  note: string;
  considered: number;
  remedied: number;
  verified: number;
  escalated: number;
  skipped: number;
  budget: { used: number; left: number };
  stopped: "done" | "budget" | "deadline" | "cap";
  actions: { ref: string; cls: DefectClass; verb: RemedyVerb; outcome: RemedyOutcome; state: DefectState; note: string }[];
};

/**
 * ONE AUTOMATED PASS.
 *
 * Ordered by impact, bounded three ways, and every action written to the audit
 * trail before the next one starts. It returns what it did AND what it refused
 * to do, because a sweep that reports only its successes is how a pipeline
 * comes to look like it is working while the escalations pile up unread.
 */
export async function sweepDefects(opts: {
  now?: Date;
  budgetMs?: number;
  /**
   * INJECTABLE, so the STATE MACHINE can be driven with outcomes a test
   * controls — the same reason `sweepPublished` takes its scorer. Feature code
   * never passes this; the route above calls with no argument at all.
   *
   * It exists because of one specific thing a mutation sweep found: the rule
   * that escalates a recurrence after a verified remedy was proven as a pure
   * function and NOT at its call site, because no executor on a keyless
   * deployment can ever return "fixed", so nothing could reach `verified` and
   * removing the call changed nothing a test could see. A value that exists on
   * one side of a boundary and never crosses it — this repository's recurring
   * defect, found in the test rather than the code for once.
   */
  executors?: Partial<Record<RemedyVerb, (d: DefectRecord, budgetMs: number) => Promise<ExecutorResult>>>;
} = {}): Promise<SweepReport> {
  const started = Date.now();
  const nowISO = (opts.now || new Date()).toISOString();
  const budgetMs = Math.max(2_000, Math.min(opts.budgetMs ?? 25_000, 120_000));
  const deadline = started + budgetMs;

  const blind = !adminConfigured;
  const report: SweepReport = {
    blind,
    note: blind
      ? "NO STORE IS CONFIGURED, so this pass can only see defects captured inside its own process. On a serverless deployment that is usually none of them: set Firebase Admin credentials and the register crosses invocations. A count of zero here means UNSEEN, not healthy."
      : "the register is shared through the store, so this pass sees what every instance captured",
    considered: 0, remedied: 0, verified: 0, escalated: 0, skipped: 0,
    budget: budgetState(nowISO), stopped: "done", actions: [],
  };

  const queue = (await listDefects(CAPS.rows)).filter((d) => d.state === "open" || d.state === "remedied");

  for (const d of queue) {
    if (report.considered >= CAPS.perSweep) { report.stopped = "cap"; break; }
    if (Date.now() > deadline) { report.stopped = "deadline"; break; }
    report.considered++;

    const remedy = remedyFor(d.cls);

    // ESCALATE-ONLY CLASSES NEVER SPEND BUDGET. A code defect's handling is a
    // note for a person, which costs nothing and must not be rationed.
    if (remedy.verb === "escalate_only") {
      const note = escalationNote({ ...d });
      mem.set(d.ref, { ...d, state: "escalated", lastRemedy: "escalate_only", lastOutcome: "unchanged", lastNote: note });
      report.escalated++;
      report.actions.push({ ref: d.ref, cls: d.cls, verb: "escalate_only", outcome: "unchanged", state: "escalated", note: "packaged for a person; nothing automated touched it" });
      audited(d, "escalate_only", "unchanged", "escalated", nowISO);
      continue;
    }

    // THE BUDGET IS CHECKED BEFORE THE EXECUTOR, not after. A pipeline that
    // spends first and counts later has no budget.
    if (budgetState(nowISO).left <= 0) {
      report.stopped = "budget";
      report.skipped++;
      break;
    }

    let result: ExecutorResult;
    try {
      spendBudget(nowISO);
      const run = opts.executors?.[remedy.verb] ?? EXECUTORS[remedy.verb];
      result = await run(d, Math.max(1_000, deadline - Date.now()));
    } catch (e) {
      // A REMEDY THAT THREW IS NOT A REMEDY THAT RAN. The attempt is counted
      // either way, so a consistently throwing executor escalates rather than
      // being retried every five minutes forever.
      result = { outcome: "errored", note: String(e instanceof Error ? e.message : e).slice(0, 200) };
    }

    const attempts = d.attempts + 1;
    const next = nextState({ state: d.state, outcome: result.outcome, attempts, cls: d.cls });
    const note = next.state === "escalated"
      ? `${result.note} — ${next.because}\n\n${escalationNote({ ...d, attempts })}`
      : `${result.note} — ${next.because}`;

    mem.set(d.ref, { ...d, state: next.state, attempts, lastRemedy: remedy.verb, lastOutcome: result.outcome, lastNote: note });
    if (adminConfigured && adminDb) {
      try { await adminDb.collection(COLLECTION).doc(d.ref).set({ state: next.state, attempts, lastRemedy: remedy.verb, lastOutcome: result.outcome, lastNote: note }, { merge: true }); }
      catch { /* the ring has it */ }
    }

    if (next.state === "verified") report.verified++;
    else if (next.state === "escalated") report.escalated++;
    else report.remedied++;

    report.actions.push({ ref: d.ref, cls: d.cls, verb: remedy.verb, outcome: result.outcome, state: next.state, note: result.note.slice(0, 200) });
    audited(d, remedy.verb, result.outcome, next.state, nowISO);
  }

  report.budget = budgetState(nowISO);
  return report;
}

/**
 * EVERY AUTOMATED ACTION IS WRITTEN DOWN, including the ones that did nothing.
 *
 * Not for tidiness: an automated system that acts on a production deployment
 * must be able to answer "what did you do, and why, at 03:12" afterwards, and
 * the answer cannot be reconstructed from the outcome. The actor is `system`
 * and names this pipeline, so an operator reading the trail can tell a
 * machine's action from a person's without guessing.
 */
function audited(d: DefectRecord, verb: RemedyVerb, outcome: RemedyOutcome, state: DefectState, nowISO: string): void {
  audit.record({
    actorType: "system",
    actor: "defect-pipeline",
    action: `defect.${verb}`,
    resource: "defect",
    resourceId: d.ref,
    ...(d.brandId ? { brandId: d.brandId } : {}),
    reason: `${d.cls} → ${outcome} → ${state}`,
    meta: { route: d.route, count: d.count, attempts: d.attempts + 1 },
    nowISO,
  });
}

/** For tests: the register and the budget, back to empty. */
export function __resetDefects(): void {
  mem.clear();
  remediesToday = { day: "", used: 0 };
  seq = 0;
}
