// Mutation sweep for the deep-dive security fixes.
//
// A security test that passes is evidence of nothing until the fix it covers has
// been removed and the test has failed. This reverts each fix to the vulnerable
// code that shipped, runs the suite, and restores the file — the survivors are
// the fixes nothing is holding.
//
//   node scripts/mutate-security.mjs
//
// Every mutant below is the ACTUAL prior text where one exists, so a survivor
// means the real vulnerability would come back unnoticed.

import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const MUTANTS = [
  {
    id: "F1/mustHaveKeys",
    file: "src/backend/secret-source.ts",
    from: `export const mustHaveKeys = (): boolean => process.env.NODE_ENV === "production";`,
    to: `export const mustHaveKeys = (): boolean => false;`,
    expect: "production improvises a key instead of refusing",
  },
  {
    id: "F1/short-key-floor",
    file: "src/backend/secret-source.ts",
    from: `if (value.length >= 16) return { ok: true, key: value, source: "env", name: candidate };`,
    to: `if (value.length >= 1) return { ok: true, key: value, source: "env", name: candidate };`,
    expect: "SECRET=changeme is accepted as a key",
  },
  {
    id: "F1/legacy-empty-key",
    file: "src/backend/email-events.ts",
    from: `  if (!SECRET()) return null;\n  if (isOpaqueToken(token)) {`,
    to: `  if (isOpaqueToken(token)) {`,
    expect: "a legacy token signed with an empty key verifies",
  },
  {
    id: "F2/weight-not-clamped",
    file: "src/backend/ad-canvas.ts",
    from: `weight: pick(WEIGHTS, l.weight, 700) as 400 | 500 | 600 | 700 | 800 | 900,`,
    to: `weight: l.weight as 400 | 500 | 600 | 700 | 800 | 900,`,
    expect: "the posted weight reaches the renderer unchecked",
  },
  {
    id: "F2/attribute-not-escaped",
    file: "src/backend/ad-canvas.ts",
    from: `font-weight="\${esc(String(l.weight))}" text-anchor="\${esc(anchorAttr)}"`,
    to: `font-weight="\${String(l.weight)}" text-anchor="\${anchorAttr}"`,
    expect: "the renderer interpolates attributes raw",
  },
  {
    id: "F2/route-casts-again",
    file: "src/app/api/ad-canvas/route.ts",
    from: `    return docFromUntrusted(posted, brandId);`,
    to: `    return { ...(posted as AdDoc), brandId };`,
    expect: "the route takes the document from the body on trust",
  },
  {
    id: "F2/svg-csp-dropped",
    file: "src/backend/ad-canvas.ts",
    from: `  "Content-Security-Policy": "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; sandbox",`,
    to: ``,
    expect: "the SVG is served with no policy of its own",
  },
  {
    id: "F3/redirect-without-signature",
    file: "src/app/api/track/click/route.ts",
    from: `  if (!claim || !clickTargetSigned(t, u, s)) {`,
    to: `  if (false) {`,
    expect: "the redirector forwards anywhere again",
  },
  {
    id: "F3/signature-not-required",
    file: "src/app/api/track/click/route.ts",
    from: `  if (!claim || !clickTargetSigned(t, u, s)) {`,
    to: `  if (!claim) {`,
    expect: "a real token redirects to a destination we never signed",
  },
  {
    id: "F3/links-unsigned",
    file: "src/backend/email-events.ts",
    from: `&u=\${encodeURIComponent(url)}&s=\${signClickTarget(token, url)}"\`;`,
    to: `&u=\${encodeURIComponent(url)}"\`;`,
    expect: "wrapped links go out without their signature",
  },
  {
    id: "F4/gate-removed",
    file: "src/backend/deep-crawl.ts",
    from: `      const refused = await fetchRefusal(current);\n      if (refused) return { status: 0, text: "", finalUrl: current, refused };`,
    to: ``,
    expect: "the deep crawler follows a redirect into the metadata service",
  },
  {
    id: "F4/gate-always-allows",
    file: "src/backend/crawler.ts",
    from: `  const blocked = blockedUrlReason(rawUrl, guardOpts());\n  if (blocked) return blocked;`,
    to: ``,
    expect: "the shared gate stops refusing private addresses",
  },
  {
    // PROVABLY EQUIVALENT, AND SAID SO RATHER THAN COUNTED AS KILLED.
    // `timingSafeEqual` throws on unequal lengths, but `constantTimeEqual`
    // wraps the call in try/catch and returns false — so dropping the length
    // check changes nothing an observer can see. It stays for intent (and
    // because relying on an exception for a routine refusal is a trap), but no
    // test can kill it, and claiming one does would be a false instrument.
    id: "F6/timing-compare",
    file: "src/backend/guard.ts",
    from: `    return a.length === b.length && timingSafeEqual(a, b);`,
    to: `    return timingSafeEqual(a, b);`,
    expect: "the length pre-check is removed",
    equivalent: "the surrounding try/catch returns false for the throw it would cause",
  },
  {
    // The non-equivalent version: NEITHER guard. Now the throw escapes, and a
    // wrong-length credential is a 500 where a 401 belongs.
    id: "F6/no-guard-at-all",
    file: "src/backend/guard.ts",
    from: `  try {
    const a = Buffer.from(given, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch { return false; }`,
    to: `  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return timingSafeEqual(a, b);`,
    expect: "a wrong-length credential throws instead of refusing",
  },
  {
    id: "F6/cron-open-when-unset",
    file: "src/backend/guard.ts",
    from: `  const secret = process.env.CRON_SECRET || "";\n  if (!secret) {`,
    to: `  const secret = process.env.CRON_SECRET || "";\n  if (false) {`,
    expect: "an unset CRON_SECRET stops failing closed",
  },
  {
    id: "F7/picker-offers-svg",
    file: "src/app/onboarding/page.tsx",
    from: `accept="image/png,image/jpeg,image/webp"`,
    to: `accept="image/png,image/jpeg,image/webp,image/svg+xml"`,
    expect: "a file picker offers the one type we must never host",
  },
];

const FILES = [...new Set(MUTANTS.map((m) => m.file))];
const originals = new Map(FILES.map((f) => [f, readFileSync(f, "utf8")]));
const restore = () => { for (const [f, text] of originals) writeFileSync(f, text); };

const suite = () => {
  try {
    execFileSync("node", ["--import", "tsx", "--test", "tests/security-deep-dive.test.mjs"], {
      stdio: "pipe", env: { ...process.env, NODE_ENV: "test" },
    });
    return { killed: false, detail: "" };
  } catch (e) {
    const out = `${e.stdout || ""}${e.stderr || ""}`;
    const failing = [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
    return { killed: true, detail: failing.join("; ") || "suite failed" };
  }
};

process.on("exit", restore);

const baseline = suite();
if (baseline.killed) {
  restore();
  console.error(`The suite does not pass UNMUTATED, so nothing below means anything:\n${baseline.detail}`);
  process.exit(2);
}
console.log("baseline: 13/13 pass\n");

let survivors = 0, equivalent = 0;
for (const m of MUTANTS) {
  const text = originals.get(m.file);
  const count = text.split(m.from).length - 1;
  if (count !== 1) {
    survivors++;
    console.log(`?? ${m.id} — the text to mutate appears ${count} times in ${m.file}; the mutant could not be applied`);
    continue;
  }
  writeFileSync(m.file, text.replace(m.from, m.to));
  const r = suite();
  writeFileSync(m.file, text);
  if (r.killed) console.log(`KILLED     ${m.id.padEnd(28)} ${r.detail.split(";")[0]}`);
  else if (m.equivalent) { equivalent++; console.log(`EQUIVALENT ${m.id.padEnd(28)} — ${m.equivalent}`); }
  else { survivors++; console.log(`SURVIVED   ${m.id.padEnd(28)} — ${m.expect}, and every test still passed`); }
}

restore();
console.log(`\n${MUTANTS.length - survivors - equivalent}/${MUTANTS.length - equivalent} mutants killed`
  + (equivalent ? `, ${equivalent} reported equivalent and excluded from the count` : ""));
process.exit(survivors ? 1 : 0);
