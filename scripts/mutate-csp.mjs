// MUTATION CHECK — DOES tests/csp-rollout.test.mjs ACTUALLY HOLD ANYTHING?
//
// A test that passes is not evidence; a test that FAILS when the thing it
// guards is broken is. Each entry below breaks one property on purpose and the
// suite must notice. Nothing is left behind: the original file is written back
// whether the run passes or throws.
//
// ONE MUTANT HERE WAS WRITTEN WRONG FIRST AND IS WORTH REMEMBERING. The
// "POST demands a credential" mutant originally inserted `requireAuth`, and it
// SURVIVED — not because the test is weak, but because with no Firebase Admin
// `requireAuth` returns `{ok:true, enforced:false}`, so the mutant did not in
// fact refuse anybody (STATE.md §7 says exactly this). It now checks for a
// bearer header directly, which is a real refusal, and the test kills it.
//
//   npm run mutate:csp

import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const MUTANTS = [
  ["src/backend/csp-reports.ts", "no reports is read as safe",
    "      safeToEnforce: null,", "      safeToEnforce: true,"],
  ["src/app/api/csp-report/route.ts", "the POST demands a credential",
    "const rl = rateLimit(clientKey(req, \"csp-report\"), 240, 60_000, Date.now());",
    "if (!(req.headers.get(\"authorization\") || \"\").startsWith(\"Bearer \")) return new NextResponse(null, { status: 401 });\n  const rl = rateLimit(clientKey(req, \"csp-report\"), 240, 60_000, Date.now());"],
  ["src/app/api/csp-report/route.ts", "the GET summary is public",
    "  if (!privileged) {", "  if (false) {"],
  ["src/app/api/csp-report/route.ts", "junk is answered with an error",
    "  } catch { /* unparseable is not worth an answer either */ }",
    "  } catch { return new NextResponse(null, { status: 400 }); }"],
  ["src/app/api/csp-report/route.ts", "an oversized body is rejected loudly",
    "if (raw.length > MAX_BODY) return new NextResponse(null, { status: 204 });",
    "if (raw.length > MAX_BODY) return new NextResponse(null, { status: 413 });"],
  ["public/.well-known/security.txt", "Contact points at a page that does not exist",
    "Contact: https://www.marketwaros.com/contact", "Contact: https://www.marketwaros.com/security-reports"],
  ["public/.well-known/security.txt", "the file has already expired",
    "Expires: 2027-12-12T00:00:00.000Z", "Expires: 2025-01-01T00:00:00.000Z"],
  ["public/.well-known/security.txt", "French is not offered",
    "Preferred-Languages: en, fr", "Preferred-Languages: en"],
  ["next.config.mjs", "the report-only policy allows inline script too",
    "`script-src 'self'${DEV_EVAL} https://www.googletagmanager.com ${META}`,",
    "`script-src 'self' 'unsafe-inline'${DEV_EVAL} https://www.googletagmanager.com ${META}`,"],
  ["next.config.mjs", "reports have nowhere to go",
    /\s*"report-uri \/api\/csp-report",/, ""],
];

let killed = 0, survived = [], equivalent = [];
for (const [file, label, find, repl] of MUTANTS) {
  const orig = readFileSync(file, "utf8");
  const next = orig.replace(find, repl);
  if (next === orig) { console.log(`SKIP  ${label} — the mutation did not apply`); continue; }
  writeFileSync(file, next);
  let out = "";
  try {
    out = execFileSync("node", ["--import", "tsx", "--test", "tests/csp-rollout.test.mjs"],
      { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) { out = (e.stdout || "") + (e.stderr || ""); }
  writeFileSync(file, orig);
  const fails = [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  if (fails.length) { killed++; console.log(`KILLED  ${label}\n        by: ${fails[0]}`); }
  else { survived.push(label); console.log(`SURVIVED  ${label}`); }
}
console.log(`\nmutate:csp — ${killed} killed, ${survived.length} survived of ${MUTANTS.length}`);
if (survived.length) { console.log("Survivors:"); survived.forEach((s) => console.log("  - " + s)); process.exit(1); }
