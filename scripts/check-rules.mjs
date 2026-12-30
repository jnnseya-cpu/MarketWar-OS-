#!/usr/bin/env node
// check:rules — hold firestore.rules against what the code actually does.
//
// WHY THIS GATE EXISTS. The browser holds a PUBLIC Firebase config (apiKey,
// projectId are in the client bundle by necessity, because client auth needs
// them). So any signed-in customer can open a console, instantiate the client
// SDK against our project, and talk to Firestore DIRECTLY, with every API route
// and every server-side ownership check out of the path. `firestore.rules` is
// the only thing between that request and the data. It is not decoration and it
// is not defence in depth — for that one path it IS the defence.
//
// Three things can go wrong, and none of them is visible by reading the file:
//
//   1. THE CATCH-ALL GOES. Every collection the code uses that has no explicit
//      stanza is protected by `match /{document=**} { allow read, write: if
//      false; }` and by nothing else. Weaken it and 50-odd collections open at
//      once, silently, with every explicit stanza still looking correct.
//
//   2. A GRANT NAMES A COLLECTION THAT DOES NOT EXIST. Harmless today and live
//      the day the collection appears, with the rule never re-read because it
//      was written long ago and "already reviewed". §194 found exactly this: a
//      read grant on `businesses` whose comment promised an agency check the
//      rule did not perform — one claim, any agency, every business document on
//      the platform. It was latent only because no code issues the claim.
//
//   3. A RULE READS A CLAIM NOTHING ISSUES. `setCustomUserClaims` appears
//      nowhere in src/, so every claim-gated rule currently denies EVERYONE.
//      That is the safe direction, but it means those rules have never once
//      been exercised by a real request, and the first line of code that issues
//      a claim turns all of them on at the same moment.
//
// So the gate asserts the three invariants a reader cannot check by eye, and
// records the claim registry as data rather than as a comment that drifts.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, extname } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const fail = [];
const note = [];

// ── Collections a rule may grant on even though no code uses them yet ────────
// A granting stanza for a collection the code does not touch is defect class 2
// above. Keeping it is correct (the Additive-Only Law: a rule is a delivered
// specification and removing one is a downgrade), but it must be DECLARED, so
// that "we meant this" is a committed fact rather than an assumption, and so
// that adding the collection later lands on a rule somebody chose.
const RESERVED = {
  tenants: "v3.0 spec 6.2: per-tenant subtree, gated on a tenantId claim. No code writes /tenants — tenant scoping is enforced server-side by brand ownership instead. Kept as the rule a tenant subtree would need.",
  users: "v3.0 spec 6.2.1: owner-only read, writes service-only. The platform keeps profile data in Firebase Auth rather than a /users document, so nothing writes it.",
  businesses: "v3.0 spec 6.2.2. The agency-read path §194 narrowed. No code writes /businesses — brand records live in /brands.",
  acuWallets: "Production architecture §20/§22: org-member read. The shipped wallet is /org_wallets (deny-all), written by the Stripe webhook through the Admin SDK.",
  acuTransactions: "Production architecture §20: append-only ledger, org-member read. The shipped ledger is /acu_ledger (no explicit stanza, so catch-all deny).",
  acuReservations: "Production architecture §20: org-member read on reservations. Not yet written by any code.",
  aiJobs: "Production architecture §35: org-member read on AI jobs. The shipped collection is /ai_jobs (catch-all deny).",
  generatedAssets: "Production architecture §35: org-member read on generated assets. Not yet written by any code.",
  subscriptions: "Production architecture §22: org-member read on subscriptions. Subscription state is kept on the wallet document instead.",
  providerModels: "Model registry catalogue, authenticated read. Carries no secrets and no prices by specification. Not yet written by any code.",
  providerHealth: "Provider health catalogue, authenticated read. The shipped provider health is computed in-process (enrichment-provider.ts), not stored.",
};

// ── Claims any rule reads, and whether anything can issue them ───────────────
// `issuedBy: null` means NO code issues it, so the rule denies everyone. The
// gate enforces that claim: a declared-never-issued claim and a call to
// setCustomUserClaims cannot both be true, because the day one appears every
// one of these rules turns on at once and each needs re-reading first.
const CLAIMS = {
  tenantId: { issuedBy: null, guards: "the /tenants subtree and tenant-scoped Storage paths" },
  organisationId: { issuedBy: null, guards: "org-member reads across the ModelGate/commercial collections" },
  role: { issuedBy: null, guards: "the agency_admin read path on /businesses" },
  agencyId: { issuedBy: null, guards: "which agency an agency_admin may read, paired with role" },
};

// ── Parse a rules file into stanzas ──────────────────────────────────────────
// Comments are stripped FIRST: a rule's comment is prose and has claimed things
// the rule did not do (§194), so the gate must read the rule and never the
// paragraph above it.
export function parseRules(text) {
  const src = text.replace(/\/\/[^\n]*/g, "");
  const stanzas = [];
  const stack = [];
  let i = 0;
  while (i < src.length) {
    // A path segment is either plain characters or a complete `{wildcard}`
    // group, so the regex must step OVER `{brandId}` to find the brace that
    // opens the block. Stopping at the first `{` parses `/brands/{brandId} {`
    // as the path `/brands/` with `brandId}` as its body — and that stray `}`
    // then closes the stanza before a single `allow` is read, so every rule in
    // the file reports as granting nothing.
    const m = /match\s+(\/(?:[^{}\s]|\{[^{}]*\})*)\s*\{/y;
    m.lastIndex = i;
    const hit = m.exec(src);
    if (hit) {
      stack.push({ path: hit[1].trim(), depth: stack.length, body: "" });
      i = m.lastIndex;
      continue;
    }
    const ch = src[i];
    if (ch === "}") {
      const done = stack.pop();
      if (done) stanzas.push(done);
      i += 1;
      continue;
    }
    if (stack.length) stack[stack.length - 1].body += ch;
    i += 1;
  }
  // An unbalanced file would leave entries on the stack — report rather than
  // silently analysing a partial parse.
  if (stack.length) stanzas.unclosed = stack.length;
  return stanzas;
}

// An `allow` whose condition is exactly `false` denies. Anything else grants,
// INCLUDING a condition that can never be true in practice — the gate judges
// what the rule says, not what we believe about the data.
export function allowsIn(body) {
  const out = [];
  const re = /allow\s+([a-z,\s]+?)\s*:\s*if\s+([^;]+);/g;
  let m;
  while ((m = re.exec(body))) {
    const ops = m[1].split(",").map((s) => s.trim()).filter(Boolean);
    const cond = m[2].replace(/\s+/g, " ").trim();
    out.push({ ops, cond, grants: cond !== "false" });
  }
  return out;
}

// ── What the code actually touches ───────────────────────────────────────────
function walk(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, acc);
    else if ([".ts", ".tsx"].includes(extname(p))) acc.push(p);
  }
  return acc;
}

export function collectionsUsedByCode() {
const codeCollections = new Set();
for (const file of walk(join(ROOT, "src"))) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue; // a file we cannot read is reported by check:orphans, not here
  }
  // Literal form: adminDb.collection("brands") / collection(db, "brands").
  for (const m of text.matchAll(/\.collection\(\s*"([a-zA-Z_][a-zA-Z0-9_]*)"\s*\)/g)) codeCollections.add(m[1]);
  for (const m of text.matchAll(/\bcollection\(\s*\w+\s*,\s*"([a-zA-Z_][a-zA-Z0-9_]*)"\s*\)/g)) codeCollections.add(m[1]);

  // Constant form, which is how MOST of the stores do it:
  //   const COLLECTION = "brands";  …  adminDb.collection(COLLECTION)
  // Reading only the literal form sees 36 of the platform's collections and
  // misses 50-odd, which makes invariant 2 report a live collection as absent
  // — the gate then fails for a reason unrelated to what it tests. So resolve
  // the IDENTIFIER rather than guessing from its name: collect every
  // string-valued const, then look up the ones actually passed to collection().
  const consts = new Map();
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=]+)?=\s*"([a-zA-Z_][a-zA-Z0-9_]*)"/g)) {
    consts.set(m[1], m[2]);
  }
  for (const m of text.matchAll(/\.collection\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
    const v = consts.get(m[1]);
    if (v) codeCollections.add(v);
  }
  for (const m of text.matchAll(/\bcollection\(\s*\w+\s*,\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
    const v = consts.get(m[1]);
    if (v) codeCollections.add(v);
  }
}
  return codeCollections;
}

// ── Collection a stanza path names ──────────────────────────────────────────
export const collectionOf = (path) => {
  // Paths are relative to the service root; the wrapper is
  // /databases/{database}/documents, whose own stanza is not a collection.
  const seg = path.replace(/^\//, "").split("/")[0];
  return /^\{/.test(seg) ? null : seg;
};

export const CATCH_ALL = /^\/\{document=\*\*\}$/;

function main() {
const codeCollections = collectionsUsedByCode();

// ── Invariant 1: the catch-all deny is present and total ─────────────────────
const rulesText = readFileSync(join(ROOT, "firestore.rules"), "utf8");
const stanzas = parseRules(rulesText);

if (stanzas.unclosed) fail.push(`firestore.rules did not parse: ${stanzas.unclosed} unclosed match block(s)`);
const catchAll = stanzas.find((s) => CATCH_ALL.test(s.path));
if (!catchAll) {
  fail.push("firestore.rules has NO catch-all `match /{document=**}`. Every collection without an explicit stanza is then governed by nothing, which in Firestore means denied — but relying on the absence of a rule is not the same as stating the rule, and a later stanza could change it.");
} else {
  const allows = allowsIn(catchAll.body);
  const ops = new Set(allows.filter((a) => !a.grants).flatMap((a) => a.ops));
  for (const need of ["read", "write"]) {
    if (!ops.has(need)) {
      fail.push(`the catch-all \`match /{document=**}\` does not deny ${need}. ${codeCollections.size} collections the code uses depend on it; weakening it opens all of them at once.`);
    }
  }
  if (allows.some((a) => a.grants)) {
    fail.push(`the catch-all \`match /{document=**}\` GRANTS something: \`${allows.find((a) => a.grants).cond}\`. A grant there applies to every collection on the platform, present and future.`);
  }
}

// ── Invariant 2: a grant names a collection the code uses, or is declared ────
const granting = new Map();
for (const s of stanzas) {
  const name = collectionOf(s.path);
  if (!name || name === "databases") continue;
  if (allowsIn(s.body).some((a) => a.grants)) granting.set(name, s.path);
}

for (const [name, path] of granting) {
  if (codeCollections.has(name)) continue;
  if (RESERVED[name]) continue;
  fail.push(`\`match ${path}\` GRANTS access, but no code reads or writes the \`${name}\` collection. That is §194's defect shape: a grant nobody re-reads, which goes live the day the collection appears. Either add it to RESERVED in this script with the reason it is kept, or make the stanza deny.`);
}
for (const name of Object.keys(RESERVED)) {
  if (!granting.has(name)) {
    fail.push(`\`${name}\` is declared RESERVED in this script, but firestore.rules no longer has a granting stanza for it. Remove the RESERVED entry — a declaration for a rule that is gone is the comment-drift this gate exists to stop.`);
  }
}

// ── Invariant 3: every claim a rule reads is registered ──────────────────────
const claimsRead = new Set();
for (const m of rulesText.replace(/\/\/[^\n]*/g, "").matchAll(/request\.auth\.token\.get\(\s*'([a-zA-Z_]+)'/g)) claimsRead.add(m[1]);
for (const m of rulesText.replace(/\/\/[^\n]*/g, "").matchAll(/request\.auth\.token\.([a-zA-Z_]+)/g)) {
  if (m[1] !== "get") claimsRead.add(m[1]);
}

for (const claim of claimsRead) {
  if (!CLAIMS[claim]) {
    fail.push(`firestore.rules gates on the custom claim \`${claim}\`, which is not in this script's CLAIMS registry. Every claim needs an entry saying what issues it — a rule gated on a claim nothing issues denies everyone, which is safe but means the rule has never been exercised.`);
  }
}
for (const claim of Object.keys(CLAIMS)) {
  if (!claimsRead.has(claim)) {
    fail.push(`\`${claim}\` is in the CLAIMS registry but no rule reads it any more. Remove the entry so the registry keeps describing the rules as they are.`);
  }
}

// The tripwire. A claim declared never-issued and a call that issues one cannot
// both be true: the moment claims start being minted, every rule in invariant 3
// turns on at once, and each needs re-reading before that happens.
const neverIssued = Object.entries(CLAIMS).filter(([, v]) => v.issuedBy === null).map(([k]) => k);
if (neverIssued.length) {
  const issuers = [];
  for (const file of walk(join(ROOT, "src"))) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (/setCustomUserClaims/.test(text)) issuers.push(file.slice(ROOT.length));
  }
  if (issuers.length) {
    fail.push(
      `${issuers.length} file(s) now call setCustomUserClaims (${issuers.join(", ")}), but ${neverIssued.length} claim(s) are still declared never-issued in this script: ${neverIssued.join(", ")}. Those rules were written against a claim that could not exist and have never been exercised by a real request — re-read each one, then update CLAIMS with what issues it.`,
    );
  } else {
    note.push(`${neverIssued.length} claim(s) read by rules are never issued (${neverIssued.join(", ")}): those stanzas deny everyone, which is the safe direction.`);
  }
}

// ── Reporting ────────────────────────────────────────────────────────────────
const unruled = [...codeCollections].filter((c) => !stanzas.some((s) => collectionOf(s.path) === c)).sort();
note.push(`${codeCollections.size} collections used by src/; ${codeCollections.size - unruled.length} with an explicit stanza, ${unruled.length} relying on the catch-all deny.`);
note.push(`${granting.size} granting stanza(s): ${[...granting.keys()].sort().join(", ") || "none"}.`);

for (const n of note) console.log(`  ${n}`);
if (fail.length) {
  console.error("\ncheck:rules FAILED\n");
  for (const f of fail) console.error(`  ✗ ${f}\n`);
  process.exit(1);
}
console.log(`\ncheck:rules passed — catch-all denies, ${granting.size} grants all accounted for, ${claimsRead.size} claims registered.`);
}

// Run the gate when invoked as a script; stay silent when imported, so the
// emulator suite can reuse the readers above without re-running the checks.
if (process.argv[1] && process.argv[1].endsWith("check-rules.mjs")) main();
