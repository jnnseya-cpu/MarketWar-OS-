#!/usr/bin/env node
/**
 * drive-image — does the render-node CONTAINER actually work?
 *
 * `check:render-node` is a static gate: it walks the worker's import graph and
 * asserts every file it reaches is under a Dockerfile `COPY` prefix and every
 * package it needs is a runtime dependency. That gate was written because a
 * module the image does not carry is invisible until the container starts.
 *
 * This is the dynamic counterpart, and it has two tiers, because what can be
 * proved depends on what the machine allows:
 *
 *   TIER 1 — THE IMAGE'S CONTENTS, always runnable. Assemble EXACTLY the files
 *   the Dockerfile copies into a clean tree, install ONLY production
 *   dependencies with the image's own `npm ci --omit=dev` line, and run the
 *   worker out of it. A `src/` file the image does not copy, or a package in
 *   `devDependencies`, fails here with a module-not-found rather than at 3am in
 *   Cloud Run. This proves the file set; it does not prove Debian's ffmpeg.
 *
 *   TIER 2 — THE REAL IMAGE, when a rootless builder and the network allow it.
 *   `podman build` the actual Dockerfile and run the worker inside the result.
 *   This proves the whole thing: the base image, Debian's ffmpeg, the install,
 *   and the worker starting as `CMD` starts it.
 *
 * WHEN TIER 2 CANNOT RUN IT SAYS SO IN CAPITALS AND EXITS NON-ZERO IF ASKED TO
 * BE STRICT. A skip that reads like a pass is how this repository shipped a
 * worker that could not finish a multi-scene production (§211): the check
 * existed, ran green, and proved nothing about the configuration that ships.
 *
 *   npm run drive:image            # tier 1, plus tier 2 when it is possible
 *   npm run drive:image -- --strict  # fail if tier 2 could not run
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, cp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync } from "node:fs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STRICT = process.argv.includes("--strict");

let proven = 0;
let broken = 0;
let skipped = 0;

const ok = (cond, label, detail = "") => {
  if (cond) { proven++; console.log(`  ok   ${label}${detail ? ` — ${detail}` : ""}`); }
  else { broken++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`); }
};
const skip = (label, why) => {
  skipped++;
  console.log(`  SKIP ${label}\n       NOT PROVEN HERE: ${why}`);
};
const head = (n, t) => console.log(`\n§${n} ${t}\n${"-".repeat(Math.min(74, t.length + 4))}`);

const run = (cmd, args, opts = {}) =>
  new Promise((res) => {
    const c = spawn(cmd, args, { cwd: opts.cwd || ROOT, env: { ...process.env, ...(opts.env || {}) }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { out += d; });
    const t = setTimeout(() => c.kill("SIGKILL"), opts.timeout || 300_000);
    c.on("close", (code) => { clearTimeout(t); res({ code, out }); });
    c.on("error", (e) => { clearTimeout(t); res({ code: -1, out: String(e) }); });
  });

/** The COPY lines, read from the Dockerfile rather than assumed. */
function copyPlan() {
  const df = readFileSync(join(ROOT, "infra/render-node/Dockerfile"), "utf8");
  const paths = [];
  for (const line of df.split("\n")) {
    const m = /^\s*COPY\s+(.+)$/.exec(line);
    if (!m) continue;
    const parts = m[1].trim().split(/\s+/);
    parts.pop(); // the destination
    for (const p of parts) if (p !== "./" && p !== ".") paths.push(p);
  }
  return paths;
}

async function main() {
  console.log("drive-image — the render-node container, proven rather than described\n");

  // =========================================================================
  head(1, "TIER 1 — the worker runs from EXACTLY what the image carries");
  // =========================================================================
  const plan = copyPlan();
  ok(plan.includes("package.json") && plan.includes("src/backend") && plan.includes("src/shared")
    && plan.includes("infra/render-node") && plan.includes("tsconfig.json"),
    "the Dockerfile's COPY lines were read, not assumed", plan.join(" "));

  const tree = await mkdtemp(join(tmpdir(), "mw-image-"));
  try {
    for (const p of plan) {
      const to = join(tree, p);
      await mkdir(dirname(to), { recursive: true });
      await cp(join(ROOT, p), to, { recursive: true });
    }
    // The lockfile is the contract — npm ci refuses without it.
    if (existsSync(join(ROOT, "package-lock.json")) && !plan.includes("package-lock.json")) {
      await cp(join(ROOT, "package-lock.json"), join(tree, "package-lock.json"));
    }

    const ci = await run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: tree, timeout: 900_000 });
    ok(ci.code === 0, "production dependencies install from the lockfile alone", ci.code === 0 ? "" : ci.out.slice(-300));
    const tsx = await run("npm", ["install", "--no-save", "--no-audit", "--no-fund", "tsx"], { cwd: tree, timeout: 600_000 });
    ok(tsx.code === 0, "and tsx installs, as the image's own line does", tsx.code === 0 ? "" : tsx.out.slice(-200));

    // THE TEST THAT MATTERS: the whole worker graph loads with devDependencies
    // absent and the dashboard, pages and public assets not present at all.
    // The specifiers are built at RUNTIME, from a base string, and that is
    // deliberate rather than stylistic: they resolve against the ASSEMBLED TREE,
    // not against `scripts/`, so written as literals `check:orphans` reads them
    // as five broken imports in this file — which is exactly what it did, and it
    // was right to. Its own message names this case: "a module reached only
    // through a runtime-built string is invisible here."
    const graph = await run(process.execPath, ["--import", "tsx", "-e", `
      const B = "./src/backend/";
      const d = await import(B + "video-director.ts");
      const j = await import(B + "video-jobs.ts");
      const c = await import(B + "video-compose.ts");
      const r = await import(B + "video-render-local.ts");
      if (typeof d.produce !== "function") throw new Error("produce missing");
      if (typeof j.enqueueStudioProduction !== "function") throw new Error("enqueue missing");
      if (c.xfadeFor("crossfade") !== "fade") throw new Error("compose wrong");
      if (typeof r.renderCapability !== "function") throw new Error("capability missing");
      if (typeof r.probeFilters !== "function") throw new Error("filter probe missing");
      const f = await r.probeFilters();
      console.log("GRAPH_OK kinds=" + j.VIDEO_JOB_KINDS.length + " filters=" + f.checked + " missing=" + f.missing.length);
    `], { cwd: tree, env: { NODE_ENV: "production" }, timeout: 300_000 });
    ok(/GRAPH_OK/.test(graph.out),
      "THE WHOLE WORKER GRAPH LOADS with only the image's files and prod deps",
      /GRAPH_OK/.test(graph.out) ? graph.out.trim().split("\n").pop() : graph.out.slice(-400));

    // And the worker's own entrypoint refuses rather than half-starting.
    const bare = await run(process.execPath, ["--import", "tsx", "infra/render-node/worker.mjs"],
      { cwd: tree, env: { NODE_ENV: "production", MW_API_BASE: "", VIDEO_WORKER_SECRET: "" }, timeout: 120_000 });
    ok(bare.code === 1, "the entrypoint exits 1 with no configuration", `exit ${bare.code}`);
    ok(/MW_API_BASE/.test(bare.out), "and names the variable that is missing", bare.out.trim().split("\n")[0] || "");
    ok(!/VIDEO_WORKER_SECRET=|secret=/i.test(bare.out) || !/[A-Za-z0-9]{16,}/.test(bare.out),
      "without printing a secret", "");
  } finally {
    await rm(tree, { recursive: true, force: true });
  }

  // =========================================================================
  head(2, "TIER 2 — the REAL image, built and run");
  // =========================================================================
  const builder = ["podman", "docker"].find((b) => spawnSync("sh", ["-c", `command -v ${b}`]).status === 0);
  const daemonless = builder === "podman";
  const dockerUsable = builder === "docker" && existsSync("/var/run/docker.sock");

  if (!builder) {
    skip("the image builds", "no container builder on this machine (tried podman, docker).");
  } else if (!daemonless && !dockerUsable) {
    skip("the image builds", "docker is installed but there is NO DAEMON (/var/run/docker.sock is absent), and podman is not available.");
  } else {
    // Debian's apt mirror has to be reachable for the ffmpeg layer.
    const dns = spawnSync("getent", ["hosts", "deb.debian.org"]).status === 0;
    if (!dns) {
      skip("the image builds",
        "deb.debian.org does not resolve on this machine, so the image's `apt-get install ffmpeg` layer cannot run. " +
        "The base image pulls and every other layer is fine — this is the environment's network policy, not the Dockerfile.");
    } else {
      const build = await run(builder, ["build", "-f", "infra/render-node/Dockerfile", "-t", "mw-render-node:drive", "."], { timeout: 1_800_000 });
      ok(build.code === 0, "THE IMAGE BUILDS", build.code === 0 ? "" : build.out.slice(-600));

      if (build.code === 0) {
        const ff = await run(builder, ["run", "--rm", "mw-render-node:drive", "ffmpeg", "-version"], { timeout: 300_000 });
        ok(/ffmpeg version/.test(ff.out), "and it has a working ffmpeg", (ff.out.split("\n")[0] || "").slice(0, 80));

        const fp = await run(builder, ["run", "--rm", "mw-render-node:drive", "ffprobe", "-version"], { timeout: 300_000 });
        ok(/ffprobe version/.test(fp.out), "and ffprobe, which the quality gate needs", (fp.out.split("\n")[0] || "").slice(0, 80));

        // The CMD, exactly as Cloud Run would start it, with nothing configured.
        const cmd = await run(builder, ["run", "--rm", "mw-render-node:drive"], { timeout: 300_000 });
        ok(cmd.code === 1, "the container's own CMD exits 1 with no configuration", `exit ${cmd.code}`);
        ok(/MW_API_BASE/.test(cmd.out), "naming the variable that is missing", cmd.out.trim().split("\n")[0] || "");

        // And the director graph loads INSIDE the image.
        const inside = await run(builder, [
          "run", "--rm", "mw-render-node:drive",
          "node", "--import", "tsx", "-e",
          // Built at runtime for the same reason as above: this path resolves
          // inside the IMAGE, not in `scripts/`.
          'const B = "./src/backend/"; const d = await import(B + "video-director.ts"); console.log("INSIDE_OK " + typeof d.produce);',
        ], { timeout: 600_000 });
        ok(/INSIDE_OK function/.test(inside.out),
          "AND THE DIRECTOR LOADS INSIDE THE IMAGE — the file set really is sufficient",
          /INSIDE_OK/.test(inside.out) ? "" : inside.out.slice(-400));
      }
    }
  }

  console.log(`\n${proven} proven, ${broken} broken`);
  if (skipped) {
    console.log(`${skipped} CHECK GROUP(S) NOT PROVEN HERE — read the SKIP lines above. ` +
      `A skip is not a pass.${STRICT ? " --strict was given, so this run FAILS." : ""}`);
  }
  const bad = broken > 0 || (STRICT && skipped > 0);
  console.log(bad ? "FAILED" : "ALL CHECKS PASSED");
  process.exit(bad ? 1 : 0);
}

main().catch((e) => { console.error("DRIVER CRASHED:", e); process.exit(1); });
