// Mutation sweep for the money path.
//
//   node scripts/mutate-money.mjs
//
// The checkout stamps an org id; the webhook reads it back. Nothing used to
// hold those two together, and the failure if they drift is the worst one here:
// the customer pays, Stripe records a green delivery, the signature verifies,
// and the credit lands nowhere. `tests/checkout-request.test.mjs` asserts the
// join — these mutants are what it is worth.
//
// Each mutant is a change somebody could plausibly make while tidying: a
// renamed metadata key, a dropped stamp, a mode that looks equivalent. A
// survivor means that change ships silently and the next payment is lost.

import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const SUITES = ["tests/checkout-request.test.mjs", "tests/price-locks.test.mjs"];

const MUTANTS = [
  {
    id: "checkout/no-subscription-stamp",
    file: "src/backend/checkout.ts",
    from: `      "subscription_data[metadata][orgId]": orgId,\n`,
    to: "",
    expect: "month one credits and every month after it credits nobody",
  },
  {
    id: "checkout/renamed-metadata-key",
    file: "src/backend/checkout.ts",
    from: `      "metadata[orgId]": orgId,`,
    to: `      "metadata[org_id]": orgId,`,
    expect: "the session carries an org id under a name the webhook does not read",
  },
  {
    id: "checkout/one-off-not-subscription",
    file: "src/backend/checkout.ts",
    from: `    mode: "subscription",\n    success_url: \`\${APP_URL}/dashboard?subscribed=`,
    to: `    mode: "payment",\n    success_url: \`\${APP_URL}/dashboard?subscribed=`,
    expect: "a plan is sold as a single payment that never renews",
  },
  {
    id: "checkout/amount-in-pounds-not-pence",
    file: "src/backend/checkout.ts",
    from: `    "line_items[0][price_data][unit_amount]": String(Math.round(amountGbp * 100)),\n    "line_items[0][price_data][recurring][interval]": interval,`,
    to: `    "line_items[0][price_data][unit_amount]": String(Math.round(amountGbp)),\n    "line_items[0][price_data][recurring][interval]": interval,`,
    expect: "a £49 plan is sold for 49 pence",
  },
  {
    id: "checkout/annual-billed-monthly",
    file: "src/backend/checkout.ts",
    from: `  const interval = cycle === "annual" ? "year" : "month";`,
    to: `  const interval = "month";`,
    expect: "an annual subscription bills every month at the annual price",
  },
  {
    id: "webhook/forgets-the-subscription-metadata",
    file: "src/backend/stripe-billing.ts",
    from: `    ((obj.subscription_details as Record<string, unknown> | undefined)?.metadata as Record<string, unknown> | undefined)?.orgId,`,
    to: "",
    expect: "the recurring invoice's org id is no longer looked for",
  },
  {
    id: "wallet/cycle-dropped-in-demo",
    file: "src/backend/wallet.ts",
    from: `await creditAcus(id, credit - settled, outcome.planId, outcome.cycle ?? undefined);`,
    to: `await creditAcus(id, credit - settled, outcome.planId);`,
    expect: "a subscriber has no billing cycle, so mid-cycle price protection never applies to them",
  },
];

const FILES = [...new Set(MUTANTS.map((m) => m.file))];
const originals = new Map(FILES.map((f) => [f, readFileSync(f, "utf8")]));
const restore = () => { for (const [f, text] of originals) writeFileSync(f, text); };
process.on("exit", restore);

const suite = () => {
  try {
    execFileSync("node", ["--import", "tsx", "--test", ...SUITES], {
      stdio: "pipe", env: { ...process.env, NODE_ENV: "test" },
    });
    return { killed: false, detail: "" };
  } catch (e) {
    const out = `${e.stdout || ""}${e.stderr || ""}`;
    const failing = [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
    return { killed: true, detail: failing[0] || "suite failed" };
  }
};

const baseline = suite();
if (baseline.killed) {
  restore();
  console.error(`The suites do not pass UNMUTATED, so nothing below means anything:\n${baseline.detail}`);
  process.exit(2);
}
console.log(`baseline: ${SUITES.join(" + ")} pass\n`);

let survivors = 0;
for (const m of MUTANTS) {
  const text = originals.get(m.file);
  const count = text.split(m.from).length - 1;
  if (count !== 1) {
    survivors++;
    console.log(`??         ${m.id.padEnd(36)} the text appears ${count} times in ${m.file}; not applied`);
    continue;
  }
  writeFileSync(m.file, text.replace(m.from, m.to));
  const r = suite();
  writeFileSync(m.file, text);
  if (r.killed) console.log(`KILLED     ${m.id.padEnd(36)} ${r.detail}`);
  else { survivors++; console.log(`SURVIVED   ${m.id.padEnd(36)} — ${m.expect}, and every test still passed`); }
}

restore();
console.log(`\n${MUTANTS.length - survivors}/${MUTANTS.length} mutants killed`);
process.exit(survivors ? 1 : 0);
