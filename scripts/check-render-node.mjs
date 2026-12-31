#!/usr/bin/env node
/**
 * Can the render node's IMAGE actually run the render node?
 *
 * THE DEPLOY-BREAKING DEFECT THIS CATCHES. `infra/render-node/Dockerfile` copies
 * only `src/backend`, `src/shared` and `infra/render-node` — not the whole tree,
 * because a container whose only job is to render has no use for the dashboard,
 * the pages or the public assets. And it installs with `npm ci --omit=dev`,
 * because a production image should not carry the test runner.
 *
 * Both of those are correct and both are fragile in the same way: nothing in the
 * repository stops somebody adding an import that the image does not contain.
 * The failure would not appear in typecheck, in the gates, in the tests or in
 * the driver — all of which run against the full checkout with every dependency
 * installed. It would appear the first time a customer's video was queued, as a
 * module-not-found inside a container, with the production already paid for.
 *
 * So this walks the worker's REAL transitive import graph and asserts two things:
 *
 *   1. Every `src/` file it reaches is under a path the Dockerfile COPYs.
 *   2. Every bare package it reaches is a runtime `dependency`, not a
 *      `devDependency` that `--omit=dev` would strip out.
 *
 * Run by `npm run check:render-node`, and by the gate sweep.
 */

import { builtinModules } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = resolve(ROOT, "infra/render-node/worker.mjs");

/**
 * The paths the Dockerfile copies out of the repository. Kept here as the
 * single statement of what the image contains, and checked against the
 * Dockerfile itself below so the two cannot drift.
 */
const COPIED_PREFIXES = ["src/backend/", "src/shared/", "infra/render-node/"];

const BUILTINS = new Set(builtinModules);

const seen = new Set();
const srcFiles = new Set();
const packages = new Set();
const unresolved = [];

function resolveSpec(spec, fromFile) {
  let p;
  if (spec.startsWith("@/")) p = resolve(ROOT, "src", spec.slice(2));
  else if (spec.startsWith(".")) p = resolve(dirname(fromFile), spec);
  else {
    // A bare specifier: node builtins are always present, everything else has
    // to be an installed package.
    // Node's own modules are in every image, written either way.
    const bare = spec.replace(/^node:/, "").split("/")[0];
    if (!BUILTINS.has(bare)) {
      // "@scope/name" keeps two segments; "name/sub/path" keeps one.
      const parts = spec.split("/");
      packages.add(spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);
    }
    return null;
  }
  for (const cand of [p, `${p}.ts`, `${p}.tsx`, `${p}.mjs`, `${p}.js`, resolve(p, "index.ts")]) {
    if (existsSync(cand)) return cand;
  }
  unresolved.push(`${spec} (from ${relative(ROOT, fromFile)})`);
  return null;
}

function walk(file) {
  if (seen.has(file)) return;
  seen.add(file);
  if (file.startsWith(resolve(ROOT, "src"))) srcFiles.add(relative(ROOT, file));

  const src = readFileSync(file, "utf8");
  // THE SCANNER'S OWN DEFECT, FIXED. The first version used `[\s\S]*?` between
  // `import` and `from`, which crosses line boundaries — so a module whose prose
  // happened to contain `from "…"` inside a string had that English phrase
  // extracted as a package name. It reported "is the secret set" and "that model
  // does not exist" as missing dependencies. A check that reads its own
  // surroundings as data is worse than no check, because it fails loudly on
  // nothing and trains you to ignore it.
  //
  // The import clause now may not contain a quote or a semicolon, which keeps
  // each match inside one statement.
  const specs = [
    ...src.matchAll(/^[ \t]*import\s+(?:type\s+)?[^"';]*?from\s*["']([^"']+)["']/gm),
    ...src.matchAll(/^[ \t]*import\s*["']([^"']+)["']/gm),
    ...src.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
    ...src.matchAll(/^[ \t]*export\s+(?:type\s+)?[^"';]*?from\s*["']([^"']+)["']/gm),
  ].map((m) => m[1]);

  for (const spec of specs) {
    const r = resolveSpec(spec, file);
    if (r) walk(r);
  }
}

const problems = [];

if (!existsSync(ENTRY)) {
  problems.push("infra/render-node/worker.mjs is missing — there is no render node to check.");
} else {
  walk(ENTRY);

  // ---- 1. Everything it needs must be in the image. -----------------------
  const outside = [...srcFiles].filter((f) => !COPIED_PREFIXES.some((c) => f.startsWith(c))).sort();
  for (const f of outside) {
    problems.push(`${f} is imported by the worker but the image does not copy it — the container would crash on first use.`);
  }

  // ---- 2. Every package must survive `npm ci --omit=dev`. -----------------
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
  const deps = new Set(Object.keys(pkg.dependencies || {}));
  const devDeps = new Set(Object.keys(pkg.devDependencies || {}));
  for (const p of [...packages].sort()) {
    if (deps.has(p)) continue;
    if (devDeps.has(p)) {
      problems.push(`${p} is a devDependency but the worker imports it — \`npm ci --omit=dev\` strips it out of the image.`);
    } else {
      problems.push(`${p} is imported by the worker but is in neither dependencies nor devDependencies.`);
    }
  }

  for (const u of unresolved) problems.push(`unresolved import: ${u}`);

  // ---- 3. The worker must own the production's work directory. ------------
  //
  // THE DEFECT THIS PINS, which shipped and had to be fixed. `produce()`
  // renders in passes and hands off, and its restart point decides what is left
  // from the PROJECT RECORD, not from the filesystem. Called without a
  // `workDir` it creates a temp directory and DELETES IT in a `finally` — so
  // pass 1 renders scenes, deletes them, and the assembly later fails with "A
  // rendered scene could not be read back". Every multi-scene production on the
  // worker failed that way, after charging for the scenes that did render.
  //
  // §9 of the driver proves a multi-pass production completes WITH a stable
  // directory. This asserts the worker is the thing that passes one, which is
  // where the regression would actually be. Comments are stripped first,
  // because the last time this repository wrote a source assertion it matched
  // the comment explaining the very bug it was checking for.
  {
    const worker = readFileSync(ENTRY, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    const call = /produce\(\{[^}]*\}/.exec(worker);
    if (!call) {
      problems.push("The worker no longer calls produce({...}) — this check can no longer see what it passes.");
    } else if (!/\bworkDir\b/.test(call[0])) {
      problems.push("The worker calls produce() without a workDir. The director would make its own temp directory and DELETE it between passes, so a multi-scene production fails at the assembly after the customer has paid for the scenes that rendered.");
    }
    if (!/mkdir\(/.test(worker)) {
      problems.push("The worker passes a workDir but never creates it — the first render would fail on a missing directory.");
    }
  }

  // ---- 4. The list above must match the Dockerfile. -----------------------
  // A check whose expectations are written only in the checker is a check that
  // passes while the thing it describes has changed underneath it.
  const dockerfile = readFileSync(resolve(ROOT, "infra/render-node/Dockerfile"), "utf8");
  for (const prefix of COPIED_PREFIXES) {
    const dir = prefix.replace(/\/$/, "");
    if (!dockerfile.includes(`COPY ${dir} `)) {
      problems.push(`This check assumes the image copies ${dir}, but the Dockerfile has no "COPY ${dir}" line.`);
    }
  }

  // ---- 5. THE SECOND HOST. ------------------------------------------------
  // §234 added `.github/workflows/render.yml`, which runs the SAME worker on a
  // schedule instead of in a container. Two ways to start one program is two
  // places to get it wrong, and the container is the one that gets attention
  // because it is the one in the docs.
  //
  // The failure this pins is quiet in the worst way: the workflow omits a
  // variable, the worker calls `fatal()` at line six, the scheduled run goes red
  // every ten minutes, and because a scheduled workflow's failures reach nobody's
  // screen the queue simply never drains. The customer sees a production that
  // stays queued for ever, with no error anywhere they can read.
  const WORKFLOW = resolve(ROOT, ".github/workflows/render.yml");
  if (!existsSync(WORKFLOW)) {
    problems.push("The scheduled render workflow .github/workflows/render.yml is missing — a deployment with no container has no way to drain the queue.");
  } else {
    const wf = readFileSync(WORKFLOW, "utf8");

    // a. It must start the same entry point the same way the image does.
    const cmd = /CMD \[([^\]]+)\]/.exec(dockerfile);
    const cmdParts = cmd ? [...cmd[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
    if (cmdParts.length && !wf.includes(cmdParts.join(" "))) {
      problems.push(`The workflow does not start the worker the way the Dockerfile does (\`${cmdParts.join(" ")}\`). Two hosts running one worker differently is two behaviours to debug.`);
    }

    // b. Every variable the worker REFUSES TO START without must be passed. Read
    //    out of the worker itself rather than listed here, so adding a new
    //    `fatal()` guard cannot leave this check describing the old set.
    const workerSrc = readFileSync(ENTRY, "utf8");
    const required = [...workerSrc.matchAll(/fatal\("([A-Z][A-Z0-9_]+) is not set/g)].map((m) => m[1]);
    for (const v of required) {
      if (!wf.includes(v)) {
        problems.push(`The worker exits immediately without ${v}, and the scheduled workflow never sets it. Every run would fail at startup and the queue would never drain.`);
      }
    }

    // c. Drain-and-exit, or a scheduled run idles until the job timeout and
    //    burns the whole budget doing nothing.
    if (!/WORKER_EXIT_WHEN_IDLE/.test(wf)) {
      problems.push("The scheduled workflow does not set WORKER_EXIT_WHEN_IDLE, so the worker would idle in its long-running mode until the job times out.");
    }

    // d. A secret must never be written where a log can reach it.
    if (/\$\{\{\s*secrets\.[A-Z_]+\s*\}\}/.test(wf.replace(/^\s*[A-Z_]+:\s*\$\{\{[^}]+\}\}\s*$/gm, "")) && /run:[^\n]*secrets\./.test(wf)) {
      problems.push("The workflow interpolates a secret into a `run:` command line, where it can reach the log. Pass it through `env:` instead.");
    }
  }
}

if (problems.length) {
  console.error("check:render-node FAILED\n");
  for (const p of problems) console.error(`  • ${p}`);
  console.error(`\n${problems.length} problem(s). The render-node image could not run the worker.`);
  process.exit(1);
}

console.log(
  `check:render-node passed — the worker reaches ${srcFiles.size} src/ files and ${packages.size} package(s), all present in the image.`,
);
