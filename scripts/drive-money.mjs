// DOES A PAYMENT PROVISION THE ACCOUNT? — the step that had never been run.
//
//   npm run drive:money
//
// WHY THIS EXISTS, AND WHY IT COULD NOT EXIST UNTIL NOW.
//
// `docs/STATE.md` has carried the same sentence for months: the commercial loop
// is "proven in parts, never end to end with a buyer". The reason was mechanical
// rather than mysterious. With no Firebase Admin credentials there is no durable
// wallet, so the Stripe webhook CORRECTLY refuses to acknowledge a credit it
// cannot persist — it answers 500 so Stripe redelivers, rather than 200 while
// the ACUs vanish with the process. That refusal is right, and it meant the one
// step that decides whether this is a business — money in, plan out, credits
// spendable — had never been executed anywhere, by anyone.
//
// A Firestore EMULATOR closes that gap. Google's own client libraries read
// `FIRESTORE_EMULATOR_HOST` and send every operation there instead of to
// Google, so a project id is all the SDK needs. The store is real: real
// transactions, real documents, real idempotency. It is simply thrown away
// afterwards, which is exactly what a proof needs and a customer must never get
// (`backend/firebase-admin.ts` refuses the emulator outright beside a LIVE
// Stripe key, so the dangerous combination cannot be configured).
//
// WHAT IS REAL IN HERE: a production `next build` served by `next start`; a
// genuine HMAC signature over a genuine Stripe event shape, posted at the live
// route, verified exactly as Stripe's is; a durable wallet in a real Firestore;
// and the balance read back BY A SECOND PROCESS, because a route reporting its
// own success is not persistence.
//
// WHAT IS NOT: Stripe itself. No live key is involved and none is needed — the
// signature and the event shape are Stripe's, the acceptance of the key is the
// one leg only the real deployment can prove, and `drive:stripe-checkout`
// covers the request we send it.

import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const R = (p) => path.join(root, p);
const say = (m) => process.stdout.write(`${m}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EMU = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085").trim();
const PORT = Number(process.env.DRIVE_PORT || 3126);
const ORIGIN = `http://127.0.0.1:${PORT}`;
// A fresh project per run, so no step can pass on a document another run left
// behind. The emulator serves any number of project ids.
const PROJECT = `money-${Date.now().toString(36)}`;
const WHSEC = `whsec_${randomBytes(24).toString("hex")}`;

const steps = [];
const rec = (name, state, detail) => {
  steps.push({ name, state, detail });
  say(`${state === "pass" ? "PASS " : state === "skip" ? "SKIP " : "FAIL "} ${name}\n       ${detail}`);
};

// ---------------------------------------------------------------------------
// PRECONDITIONS. Each one says which it is, because a driver that exits 1 for a
// missing build teaches people to ignore red runs.
// ---------------------------------------------------------------------------
if (!fs.existsSync(R(".next/BUILD_ID"))) {
  say("NOT EXERCISED — no production build. Run `npm run build` first; a dev server is a different server.");
  process.exit(0);
}

// A STALE BUILD IS THE WORST OUTCOME THIS DRIVER CAN HAVE, and it already
// happened on the first run: the webhook answered "Firebase Admin is not
// configured" while the fix that configures it sat in `firebase-admin.ts`,
// unbuilt. Every step below then failed for a reason that was not the code —
// which is how a driver stops being believed. The newest source file decides.
{
  const builtAt = fs.statSync(R(".next/BUILD_ID")).mtimeMs;
  let newest = 0, newestFile = "";
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mjs|json)$/.test(name) && st.mtimeMs > newest) { newest = st.mtimeMs; newestFile = p; }
    }
  };
  walk(R("src"));
  if (newest > builtAt) {
    const mins = Math.round((newest - builtAt) / 60_000);
    say(`NOT EXERCISED — the production build is older than the source it would serve.`);
    say(`  ${path.relative(root, newestFile)} changed ${mins} minute(s) after the build.`);
    say(`  Run \`npm run build\` and try again. Driving the old build would report defects that are already fixed,`);
    say(`  or worse, report a fix that is not in there.`);
    process.exit(0);
  }
}

let emulatorUp = false;
try {
  const [h, p] = EMU.split(":");
  const res = await fetch(`http://${h}:${p}/`);
  emulatorUp = res.status < 500;
} catch { emulatorUp = false; }

if (!emulatorUp) {
  say(`NOT EXERCISED — no Firestore emulator answering on ${EMU}.`);
  say("");
  say("  This driver needs a real datastore, and that is the whole point of it:");
  say("  without one the Stripe webhook rightly refuses to acknowledge a credit");
  say("  it cannot persist, so the money path cannot be walked at all.");
  say("");
  say("  To start one (it is not a dependency of this repo — 600+ packages for a");
  say("  harness does not belong in it):");
  say("");
  say("    mkdir -p /tmp/fb && cd /tmp/fb && npm i firebase-tools");
  say("    printf '{\"emulators\":{\"firestore\":{\"port\":8085,\"host\":\"127.0.0.1\"},\"ui\":{\"enabled\":false}}}' > firebase.json");
  say("    ./node_modules/.bin/firebase emulators:start --only firestore --project money-probe");
  say("");
  say("  Then run this again. Nothing is claimed by this run.");
  process.exit(0);
}

try {
  const probe = await fetch(`${ORIGIN}/robots.txt`);
  if (probe) {
    say(`Something is already serving ${ORIGIN} (HTTP ${probe.status}). Stop it — \`fuser -k ${PORT}/tcp\` — or this would drive THAT build.`);
    process.exit(1);
  }
} catch { /* nothing listening, which is what we need */ }

// ---------------------------------------------------------------------------
// The server, with the environment the money path has never had: a webhook
// signing secret, and a durable store. Deliberately NO Stripe secret key — this
// proves the half that does not need one, and says so.
// ---------------------------------------------------------------------------
const serverEnv = {
  ...process.env,
  NODE_ENV: "production",
  FIRESTORE_EMULATOR_HOST: EMU,
  FIRESTORE_EMULATOR_PROJECT: PROJECT,
  STRIPE_WEBHOOK_SECRET: WHSEC,
  STRIPE_SECRET_KEY: "",
};
const server = spawn("npx", ["next", "start", "-p", String(PORT)], {
  detached: true, cwd: root, env: serverEnv, stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => { serverLog += d.toString(); });
server.stderr.on("data", (d) => { serverLog += d.toString(); });
const stop = () => { try { process.kill(-server.pid, "SIGKILL"); } catch { /* already gone */ } };

let up = false;
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`${ORIGIN}/robots.txt`)).ok) { up = true; break; } } catch { /* booting */ }
  await sleep(500);
}
if (!up) { say(`The server did not come up on ${PORT}.\n${serverLog.slice(-800)}`); stop(); process.exit(1); }
say(`\nProduction server on ${ORIGIN}, Firestore emulator at ${EMU}, project ${PROJECT}\n`);

// The SAME store, read from this process — a second client, so a credit that
// only existed in the server's memory cannot pass as persisted.
process.env.FIRESTORE_EMULATOR_HOST = EMU;
process.env.FIRESTORE_EMULATOR_PROJECT = PROJECT;
process.env.STRIPE_SECRET_KEY = "";
const wallet = await import(R("src/backend/wallet.ts"));
const { adminConfigured, adminDiagnostics } = await import(R("src/backend/firebase-admin.ts"));

const ORG = `buyer-${Date.now().toString(36)}`;
const signed = (payload) => {
  const ts = Math.floor(Date.now() / 1000);
  return `t=${ts},v1=${createHmac("sha256", WHSEC).update(`${ts}.${payload}`).digest("hex")}`;
};
const deliver = (payload, sig) => fetch(`${ORIGIN}/api/webhooks/stripe`, {
  method: "POST",
  headers: { "content-type": "application/json", "stripe-signature": sig ?? signed(payload) },
  body: payload,
});
const invoice = (eventId, amountPence, planId = "growth") => JSON.stringify({
  id: eventId, type: "invoice.paid", created: Math.floor(Date.now() / 1000),
  data: { object: {
    amount_paid: amountPence, currency: "gbp", subscription: `sub_${ORG}`,
    status_transitions: { paid_at: Math.floor(Date.now() / 1000) },
    subscription_details: { metadata: { orgId: ORG, planId } },
    lines: { data: [{ price: { id: `price_${planId}` }, metadata: { planId } }] },
  } },
});

try {
  // -------------------------------------------------------------------------
  // 0. THE STORE IS REAL, AND IT SAYS SO.
  // -------------------------------------------------------------------------
  if (adminConfigured && adminDiagnostics.emulator === EMU) {
    rec("The platform is running on a real datastore and names it", "pass",
      `adminConfigured: true, source "${adminDiagnostics.source}". A health report on this process would say "emulator ${EMU}" rather than appearing production-configured.`);
  } else {
    rec("The platform is running on a real datastore and names it", "fail",
      `adminConfigured: ${adminConfigured}, emulator: ${adminDiagnostics.emulator}. ${adminDiagnostics.initError || ""}`);
  }

  // -------------------------------------------------------------------------
  // 1. THE WALLET STARTS EMPTY. Stated, because every assertion below is a
  //    DIFFERENCE and a difference from an unknown number proves nothing.
  // -------------------------------------------------------------------------
  const before = await wallet.getWallet(ORG);
  rec("A new account's wallet starts at a known balance", before.balanceAcu === 0 ? "pass" : "fail",
    `${ORG} balance ${before.balanceAcu} ACU, plan ${before.planId ?? "none"}.`);

  // -------------------------------------------------------------------------
  // 2. THE PAYMENT LANDS. £49.00, signed as Stripe signs it.
  // -------------------------------------------------------------------------
  const ev1 = `evt_money_${Date.now().toString(36)}`;
  const res1 = await deliver(invoice(ev1, 4900));
  const body1 = await res1.json().catch(() => ({}));
  // THE FIELD THE ROUTE ACTUALLY ANSWERS WITH. My first version read
  // `wallet.creditedAcu`, which this route has never returned — so a delivery
  // that credited 980 ACUs was reported as "charged and served nothing". An
  // instrument wrong in the direction of ALARM is still wrong, and on the money
  // path a false alarm costs a day of looking for a defect that is not there.
  const credited = Number(
    body1?.outcome?.acusAllocated ?? body1?.wallet?.creditedAcu ?? body1?.creditedAcu ?? 0,
  );
  if (res1.ok && credited > 0) {
    rec("A paid invoice is accepted and credits the wallet", "pass",
      `£49.00 delivered, verified and acknowledged ${res1.status}. ${credited} ACUs credited, plan "${body1?.wallet?.planId ?? body1?.planId}".`);
  } else {
    rec("A paid invoice is accepted and credits the wallet", "fail",
      `Answered ${res1.status}: ${JSON.stringify(body1).slice(0, 400)}`);
  }

  // -------------------------------------------------------------------------
  // 3. IT PERSISTED. Read from this process, not from the answer the route gave
  //    about itself. This is the assertion the whole driver exists for.
  // -------------------------------------------------------------------------
  const after = await wallet.getWallet(ORG);
  if (after.balanceAcu > before.balanceAcu && after.planId) {
    rec("The credit and the plan are DURABLE — read back by a second process", "pass",
      `balance ${before.balanceAcu} → ${after.balanceAcu} ACU, plan "${after.planId}" (${after.cycle ?? "cycle unset"}). A different client, the same Firestore.`);
  } else {
    rec("The credit and the plan are DURABLE — read back by a second process", "fail",
      `balance ${after.balanceAcu}, plan ${after.planId ?? "none"} — the route reported a credit that is not in the store.`);
  }

  // -------------------------------------------------------------------------
  // 3b. AND THE CYCLE CAME WITH IT — asserted through the thing that READS it,
  //     not by looking at the field. A field nobody consults is not a feature;
  //     what matters is that a paying customer is now recognised as being on a
  //     plan, because §175's mid-cycle price protection is gated on exactly
  //     that and answered "no subscription" for every subscriber there could
  //     ever be until this run.
  // -------------------------------------------------------------------------
  const { lockedPriceAcu } = await import(R("src/backend/price-locks.ts"));
  // THE RISE HAS TO LAND AFTER THE PAYMENT, and my first fixture dated it two
  // days BEFORE — so the engine answered `paid_after` ("this cycle was paid for
  // after the correction") and the step failed on correct behaviour. The
  // scenario being proven is a customer who paid, and then a supplier put its
  // rates up, so the rise is anchored one millisecond past the payment this
  // driver just made.
  const paidAt = Date.parse(after.subscriptionCreditedAt || new Date().toISOString());
  const rise = {
    kind: "llm", fromAcu: 5, toAcu: 9, at: new Date(paidAt + 1).toISOString(),
    by: "drive:money", providerCostGbp: 0.0125,
  };
  const lock = lockedPriceAcu({ currentAcu: 9, providerCostGbp: 0.0125, rise, wallet: after, nowISO: new Date().toISOString() });
  if (lock.deferred && lock.acu === 5) {
    rec("A paying customer is protected from a mid-cycle price rise", "pass",
      `cycle "${after.cycle}" on the wallet, so the rise from 5 to 9 ACU is deferred and this customer is still charged ${lock.acu} until their next bill.`);
  } else {
    rec("A paying customer is protected from a mid-cycle price rise", "fail",
      `cycle "${after.cycle ?? "null"}" — charged ${lock.acu} ACU, deferred: ${lock.deferred}${lock.refusedDeferral ? `, refused: ${lock.refusedDeferral}` : ""}. ${lock.why}`);
  }

  // -------------------------------------------------------------------------
  // 4. THE ALLOWANCE IS THE ONE THE PRICE TABLE PROMISES. A plan that credits
  //    the wrong number is a margin defect, not a rounding one (§174: an
  //    allowance is 20% of the price paid, at 100 ACU to the pound).
  // -------------------------------------------------------------------------
  const expected = Math.round((4900 / 100) * 0.2 * 100);
  if (after.balanceAcu === expected) {
    rec("The allowance matches the published pricing law", "pass",
      `£49.00 × 20% × 100 = ${expected} ACU, and ${after.balanceAcu} were credited.`);
  } else {
    rec("The allowance matches the published pricing law", "fail",
      `£49.00 should credit ${expected} ACU (20% of the price, at 100 ACU/£). The wallet holds ${after.balanceAcu}.`);
  }

  // -------------------------------------------------------------------------
  // 5. A REDELIVERY DOES NOT CREDIT TWICE. Stripe redelivers for three days;
  //    this is the difference between idempotent and free money.
  // -------------------------------------------------------------------------
  const res2 = await deliver(invoice(ev1, 4900));
  const twice = await wallet.getWallet(ORG);
  if (res2.ok && twice.balanceAcu === after.balanceAcu) {
    rec("A redelivered invoice does not credit twice", "pass",
      `The repeat was acknowledged ${res2.status} and the balance stayed at ${twice.balanceAcu} ACU.`);
  } else {
    rec("A redelivered invoice does not credit twice", "fail",
      `Answered ${res2.status}; balance ${after.balanceAcu} → ${twice.balanceAcu}.`);
  }

  // -------------------------------------------------------------------------
  // 6. A FORGED DELIVERY IS REFUSED. Without this, step 2 proves only that
  //    anyone on the internet can mint credits.
  // -------------------------------------------------------------------------
  const forged = await deliver(invoice(`evt_forged_${Date.now()}`, 999_900), "t=1,v1=deadbeef");
  const forgedWallet = await wallet.getWallet(ORG);
  if (forged.status === 400 && forgedWallet.balanceAcu === twice.balanceAcu) {
    rec("A forged delivery is refused and credits nothing", "pass",
      `An invalid signature answered 400 and the balance stayed at ${forgedWallet.balanceAcu} ACU, so the credit above required the real secret.`);
  } else {
    rec("A forged delivery is refused and credits nothing", "fail",
      `Answered ${forged.status}; balance ${twice.balanceAcu} → ${forgedWallet.balanceAcu}.`);
  }

  // -------------------------------------------------------------------------
  // 7. THE CREDITS BUY WORK, AND THE BALANCE GOES DOWN. A plan that credits and
  //    cannot spend is a number on a screen.
  // -------------------------------------------------------------------------
  const cost = 25;
  const debit = await wallet.debitAcus(ORG, cost);
  const spent = await wallet.getWallet(ORG);
  if (debit.ok && spent.balanceAcu === forgedWallet.balanceAcu - cost) {
    rec("The credits can be spent and the balance falls", "pass",
      `Charged ${cost} ACU through the real engine: ${forgedWallet.balanceAcu} → ${spent.balanceAcu} ACU, persisted.`);
  } else {
    rec("The credits can be spent and the balance falls", "fail",
      `debit ok:${debit.ok} — balance ${forgedWallet.balanceAcu} → ${spent.balanceAcu}, expected ${forgedWallet.balanceAcu - cost}.`);
  }

  // -------------------------------------------------------------------------
  // 8. SPENDING PAST THE BALANCE IS REFUSED. "No ACUs means no AI" is an owner
  //    directive; here it is arithmetic.
  // -------------------------------------------------------------------------
  const over = await wallet.debitAcus(ORG, spent.balanceAcu + 1);
  const afterOver = await wallet.getWallet(ORG);
  if (!over.ok && afterOver.balanceAcu === spent.balanceAcu) {
    rec("A charge beyond the balance is refused and takes nothing", "pass",
      `Asked for ${spent.balanceAcu + 1} ACU against ${spent.balanceAcu}: refused, balance unchanged.`);
  } else {
    rec("A charge beyond the balance is refused and takes nothing", "fail",
      `ok:${over.ok}, balance ${spent.balanceAcu} → ${afterOver.balanceAcu}.`);
  }

  // -------------------------------------------------------------------------
  // 9. THE NEXT MONTH'S INVOICE CREDITS AGAIN. A different event id is a
  //    different payment, and a subscription that only ever credits once is a
  //    one-month product.
  // -------------------------------------------------------------------------
  const res3 = await deliver(invoice(`evt_month2_${Date.now().toString(36)}`, 4900));
  const month2 = await wallet.getWallet(ORG);
  if (res3.ok && month2.balanceAcu > afterOver.balanceAcu) {
    rec("Next month's invoice credits again", "pass",
      `A second payment took the balance ${afterOver.balanceAcu} → ${month2.balanceAcu} ACU.`);
  } else {
    rec("Next month's invoice credits again", "fail",
      `Answered ${res3.status}; balance ${afterOver.balanceAcu} → ${month2.balanceAcu}.`);
  }

  // -------------------------------------------------------------------------
  // 10. AND THE PLATFORM'S OWN GO/NO-GO STILL ANSWERS, with a durable store
  //     behind it — the report an owner reads on the morning of a launch.
  // -------------------------------------------------------------------------
  const live = await fetch(`${ORIGIN}/api/health/live`);
  const liveBody = await live.json().catch(() => ({}));
  const launch = liveBody?.launch;
  if (live.ok && launch && typeof launch.goPublic === "boolean") {
    const blockers = (launch.findings || []).filter((f) => f.severity === "blocker").map((f) => f.id);
    rec("The platform answers its own go/no-go", "pass",
      `goPublic: ${launch.goPublic}, ${launch.blockers} blocker(s), ${launch.warnings} warning(s).${blockers.length ? ` Blockers: ${blockers.join(", ")}.` : ""}`);
  } else {
    rec("The platform answers its own go/no-go", "fail", `Answered ${live.status}: ${JSON.stringify(liveBody).slice(0, 200)}`);
  }
} finally {
  stop();
}

const fails = steps.filter((s) => s.state === "fail");
const skips = steps.filter((s) => s.state === "skip");
say(`\n${steps.length - fails.length - skips.length} proven, ${fails.length} broken${skips.length ? `, ${skips.length} not exercised` : ""}`);
say("");
say("NOT PROVEN BY THIS RUN, and not claimed:");
say("  · Stripe's acceptance of the live secret key, and therefore the creation of a real");
say("    checkout session. Only the deployment can prove that: open /api/health/stripe.");
say("  · That the DEPLOYED build has this webhook's 30s ceiling (§185). Stripe's dashboard");
say("    answers it: Developers → Webhooks → send a test event and read the response.");
say("  · A real card. The charge, the receipt and the Stripe-side subscription object are");
say("    Stripe's half; everything this platform does with them is above.");
process.exit(fails.length ? 1 : 0);
