// MUTATION CHECK — DOES tests/conversation-finder.test.mjs ACTUALLY HOLD ANYTHING?
//
// A test that passes is not evidence; a test that FAILS when the thing it
// guards is broken is. Each entry below breaks one property on purpose and the
// suite must notice. The original file is written back whether the run passes
// or throws.
//
// The mutants that matter most here are the FABRICATION ones. A parser bug
// shows up as a missing row and somebody notices. A finder that quietly
// attributes a row to a source it never read, or reports the daily target as
// though it were the result, produces a confident number that is wrong — and
// this repository's own selling copy has already shipped five of those.
//
//   npm run mutate:conversations

import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const FINDER = "src/backend/conversation-finder.ts";

// ONE MUTANT IS DELIBERATELY NOT LISTED, AND REPORTING THAT IS THE HONEST MOVE.
// Breaking the `if (!origin) continue;` guard in `rankConversations` produces an
// EQUIVALENT mutant: the lead ids handed to the join come from the very mentions
// the join was built from, so the branch is unreachable under the current
// contract and no test can kill it. Listing it would have added a permanent
// survivor that looks like a weak test; pretending a test covered it (an earlier
// draft passed a conversation whose id matched itself) was worse.
const MUTANTS = [
  [FINDER, "adult subreddits are offered as reply opportunities",
    "    if (d.over_18 === true) continue;", "    if (false) continue;"],

  [FINDER, "the permalink stays relative, so the reply has nowhere to go",
    "      url: new URL(permalink, base).toString(),", "      url: permalink,"],

  [FINDER, "post score is written to authorReach, which means followers",
    "        engagement: num(d.score) + num(d.num_comments),",
    "        authorReach: num(d.score) + num(d.num_comments),"],

  [FINDER, "HTML entities are left undecoded, so the intent phrase never matches",
    '    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))',
    "    .replace(/&#x([0-9a-f]+);/gi, (m: string) => m)"],

  [FINDER, "an unclosed <p> is dropped silently, welding two sentences together",
    '    .replace(/<\\s*\\/?\\s*p[^>]*>/gi, "\\n")', '    .replace(/<\\s*\\/\\s*p\\s*>/gi, "\\n")'],

  [FINDER, "markup is left in the text",
    "    .replace(/<[^>]*>/g, \"\")", "    .replace(/<[^>]*>/g, (m: string) => m)"],

  [FINDER, "the ampersand is decoded FIRST, so a double-escaped entity becomes a tag",
    '    .replace(/&quot;/g, \'"\')', '    .replace(/&amp;/g, "&")\n    .replace(/&quot;/g, \'"\')'],

  [FINDER, "an unreachable source reports itself as read",
    "      ok: everySucceeded,", "      ok: true,"],

  [FINDER, "the failure note stops saying it could not look",
    "`${source} could not be read for ${failures.length} of ${queries.length} term(s): ${failures[0]}`,",
    "`${source} returned ${found} conversation(s).`,"],

  [FINDER, "an unreachable source is filled in with a borrowed row",
    "      if (!res.ok) {\n        failures.push(res.reason);\n        continue;\n      }",
    "      if (!res.ok) {\n        failures.push(res.reason);\n        if (conversations.length > 0) { const b = conversations[0]; conversations.push({ ...b, source, mention: { ...b.mention, id: `${source}:example` } }); found += 1; }\n        continue;\n      }"],

  [FINDER, "the honest caveat about unread sources is dropped",
    '        ? " A source that could not be read contributes nothing — it is never filled in with examples."',
    '        ? ""'],

  [FINDER, "the ceiling is reported as the number found",
    "`Found ${conversations.length} public conversation(s) against a ceiling of ${target}, from ${reachable} of ${CONVERSATION_SOURCES.length} source(s).` +",
    "`Found ${target} public conversation(s) against a ceiling of ${target}, from ${reachable} of ${CONVERSATION_SOURCES.length} source(s).` +"],

  [FINDER, "the ceiling stops capping, so a sweep runs past its budget",
    "        if (conversations.length >= target) break;\n        if (seen.has(c.mention.id)) continue;",
    "        if (seen.has(c.mention.id)) continue;"],

  [FINDER, "a row with no permalink is kept anyway",
    "    if (!id || !permalink) continue;", "    if (!id) continue;"],

  [FINDER, "the query is not encoded into the request",
    "  const q = encodeURIComponent(query);", "  const q = query;"],

  [FINDER, "Algolia is asked for stories instead of the comments where replies live",
    "&tags=comment&hitsPerPage=", "&hitsPerPage="],
];

let killed = 0;
const survived = [];
for (const [file, label, find, repl] of MUTANTS) {
  const orig = readFileSync(file, "utf8");
  const next = orig.replace(find, repl);
  if (next === orig) { console.log(`SKIP  ${label} — the mutation did not apply`); survived.push(`${label} (did not apply)`); continue; }
  writeFileSync(file, next);
  let out = "";
  try {
    out = execFileSync("node", ["--import", "tsx", "--test", "tests/conversation-finder.test.mjs"],
      { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) { out = (e.stdout || "") + (e.stderr || ""); }
  writeFileSync(file, orig);
  const fails = [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  if (fails.length) { killed++; console.log(`KILLED  ${label}\n        by: ${fails[0]}`); }
  else { survived.push(label); console.log(`SURVIVED  ${label}`); }
}
console.log(`\nmutate:conversations — ${killed} killed, ${survived.length} survived of ${MUTANTS.length}`);
if (survived.length) { console.log("Survivors:"); survived.forEach((s) => console.log("  - " + s)); process.exit(1); }
