#!/usr/bin/env node
/**
 * Drive the render node against a stand-in platform, with REAL ffmpeg.
 *
 * Not a unit test of the worker's functions — the worker is a process, and the
 * only honest way to know a process works is to start it, let it talk to
 * something that speaks the queue protocol, and count what it did.
 *
 * The stand-in implements `/api/video/jobs` exactly as the real route does:
 * claim, progress, complete, fail, wait, all behind `x-worker-secret`. What it
 * does NOT do is pretend: every FFmpeg run below is the real binary producing a
 * real file, and every assertion reads that file.
 *
 * WHAT THIS CANNOT PROVE HERE, stated rather than glossed: there is no Firebase
 * service account in this container, so `uploadPublicMedia` returns null and the
 * worker cannot store a finished file. That is not hidden — §4 below pins the
 * worker's behaviour in exactly that case, because reporting "rendered but no
 * bucket configured" is the correct thing to do and a silent success would not
 * be. The upload itself remains unverified until it runs where a bucket exists.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SECRET = "drive-secret-" + Math.random().toString(36).slice(2, 10);
let failures = 0;

function check(label, cond, detail = "") {
  if (cond) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ""}`);
  else { failures++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`); }
}

function section(n, title) { console.log(`\n§${n} ${title}`); }

function ffmpeg(args, cwd) {
  return new Promise((resolve, reject) => {
    const c = spawn("ffmpeg", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    c.stderr.on("data", (d) => { err = (err + d).slice(-3000); });
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err.slice(-400)}`))));
  });
}

function ffprobeSeconds(path) {
  return new Promise((resolve, reject) => {
    const c = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]);
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.on("error", reject);
    c.on("close", () => resolve(Number(out.trim()) || 0));
  });
}

// ---------------------------------------------------------------------------
// The stand-in platform. Records every request so the driver can COUNT, rather
// than infer from the worker's own log — an instrument that reads the thing it
// is measuring is this repository's third defect class.
// ---------------------------------------------------------------------------
function standIn(queue, sourceUrl) {
  const seen = { claim: 0, progress: 0, complete: 0, fail: 0, wait: 0, unauthorised: 0 };
  const completed = [];
  const failed = [];
  const waited = [];
  // Mutated by the handler below and read by the driver, so "the worker fetched
  // the source" is a COUNT rather than an inference from its own log.
  const out = { sourceServed: 0 };

  const server = createServer((req, res) => {
    if (req.url === "/source.mp4") {
      out.sourceServed++;
      readFile(sourceUrl).then((b) => {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": b.length });
        res.end(b);
      });
      return;
    }
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.headers["x-worker-secret"] !== SECRET) { seen.unauthorised++; return send(401, { error: "Worker only — set x-worker-secret." }); }

      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { return send(400, { error: "Invalid JSON body" }); }

      if (body.action === "claim") {
        seen.claim++;
        const next = queue.shift();
        if (!next) return send(200, { job: null });
        return send(200, next);
      }
      if (body.action === "progress") { seen.progress++; return send(200, { ok: true }); }
      if (body.action === "complete") { seen.complete++; completed.push(body); return send(200, { ok: true }); }
      if (body.action === "wait") { seen.wait++; waited.push(body); return send(200, { ok: true, attempts: 0 }); }
      if (body.action === "fail") { seen.fail++; failed.push(body); return send(200, { ok: true, refunded: 0 }); }
      return send(400, { error: "unknown action" });
    });
  });
  return { server, seen, completed, failed, waited, get sourceServed() { return out.sourceServed; } };
}

function runWorker(env, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "infra/render-node/worker.mjs"], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve({ code: -1, out, timedOut: true }); }, timeoutMs);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, timedOut: false }); });
  });
}

// ---------------------------------------------------------------------------

const dir = await mkdtemp(join(tmpdir(), "drive-render-"));
try {
  console.log("Driving the render node against a stand-in platform, with real ffmpeg.\n");

  // A real source video: 6 seconds of moving colour with a tone, so a trim can
  // be measured rather than assumed.
  const source = join(dir, "source.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=6",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", source,
  ], dir);
  const srcSeconds = await ffprobeSeconds(source);
  check("a real 6s source video exists", Math.abs(srcSeconds - 6) < 0.3, `${srcSeconds.toFixed(2)}s`);

  // -------------------------------------------------------------------------
  section(1, "The worker refuses to start without its configuration");
  // -------------------------------------------------------------------------
  const noApi = await runWorker({ MW_API_BASE: "", VIDEO_WORKER_SECRET: SECRET }, 20_000);
  check("no MW_API_BASE — exits non-zero", noApi.code !== 0, `exit ${noApi.code}`);
  check("and says which variable is missing", /MW_API_BASE/.test(noApi.out));

  const noSecret = await runWorker({ MW_API_BASE: "http://127.0.0.1:1", VIDEO_WORKER_SECRET: "" }, 20_000);
  check("no VIDEO_WORKER_SECRET — exits non-zero", noSecret.code !== 0, `exit ${noSecret.code}`);
  check("and says which variable is missing", /VIDEO_WORKER_SECRET/.test(noSecret.out));
  check("NEITHER startup log leaks a secret", !noApi.out.includes(SECRET) && !noSecret.out.includes(SECRET));

  // -------------------------------------------------------------------------
  section(2, "A wrong secret is refused by the queue, and the worker backs off");
  // -------------------------------------------------------------------------
  {
    const st = standIn([], source);
    await new Promise((r) => st.server.listen(0, "127.0.0.1", r));
    const port = st.server.address().port;
    const res = await runWorker({
      MW_API_BASE: `http://127.0.0.1:${port}`,
      VIDEO_WORKER_SECRET: "not-the-secret",
      WORKER_EXIT_WHEN_IDLE: "1", WORKER_IDLE_MS: "200",
    }, 25_000);
    st.server.close();
    check("the stand-in refused it", st.seen.unauthorised >= 1, `${st.seen.unauthorised} refused`);
    check("zero jobs were claimed", st.seen.claim === 0);
    check("the worker reported the failure", /ERROR|401/.test(res.out));
  }

  // -------------------------------------------------------------------------
  section(3, "A recipe job: the worker runs the arguments the server gave it");
  // -------------------------------------------------------------------------
  {
    // The pass is built by the REAL recipe module, not hand-written here, so
    // this exercises the contract the platform actually sends.
    const { buildRecipe } = await import("../src/backend/ffmpeg-recipes.ts");
    const passes = buildRecipe("trim", { startSec: 1, endSec: 3 });
    check("the real recipe module built the pass", passes.length === 1, `${passes.length} pass(es)`);
    check("its arguments carry $IN and $OUT", JSON.stringify(passes[0].args).includes("$IN") && JSON.stringify(passes[0].args).includes("$OUT"));

    // THE QUEUE IS FILLED AFTER THE PORT IS KNOWN. The first version of this
    // driver wrote "http://127.0.0.1:PORT/source.mp4" and never substituted
    // PORT, so the fetch failed, FFMPEG NEVER RAN, and the check "ffmpeg did not
    // reject the server's arguments" PASSED — because there was no ffmpeg to
    // reject them. A check that passes for a reason unrelated to what it tests
    // is this repository's second defect class, and it appeared here inside the
    // driver written to catch it.
    const queue = [];
    const st = standIn(queue, source);
    await new Promise((r) => st.server.listen(0, "127.0.0.1", r));
    const port = st.server.address().port;
    queue.push({
      job: {
        id: "vj_recipe1", brandId: "brand_drive", kind: "trim", status: "running",
        sourceUrl: `http://127.0.0.1:${port}/source.mp4`, params: { startSec: 1, endSec: 3 },
        outputUrls: [], chargedAcu: 6, attempts: 1, createdAt: new Date().toISOString(),
      },
      passes,
    });

    const res = await runWorker({
      MW_API_BASE: `http://127.0.0.1:${port}`,
      VIDEO_WORKER_SECRET: SECRET,
      WORKER_EXIT_WHEN_IDLE: "1", WORKER_IDLE_MS: "200", WORKER_IDLE_CLAIMS: "1",
      MW_DRIVE_SOURCE_PORT: String(port),
    }, 90_000);
    st.server.close();

    check("the job was claimed", st.seen.claim >= 1, `${st.seen.claim} claim(s)`);
    check("the worker fetched the source from the stand-in", st.sourceServed >= 1, `${st.sourceServed} fetch(es)`);
    // POSITIVE EVIDENCE that ffmpeg ran, not the absence of an error: the worker
    // reports progress only after a pass has finished, so a progress call is
    // proof a render completed. The upload then fails (§4) because there is no
    // bucket — that is a later step, and §4 is where it is pinned.
    check("ffmpeg RAN and a pass completed", st.seen.progress >= 1, `${st.seen.progress} progress report(s)`);
    check("ffmpeg did not reject the server's arguments", !/ffmpeg exited/.test(res.out), res.out.match(/ffmpeg exited[^\n]*/)?.[0] || "");
    check("the worker exited cleanly rather than hanging", !res.timedOut, `exit ${res.code}`);
    check("no log line contains the worker secret", !res.out.includes(SECRET));
  }

  // -------------------------------------------------------------------------
  section(4, "Rendered but nowhere to store it — the worker says exactly that");
  // -------------------------------------------------------------------------
  {
    // THE POINT OF THIS SECTION. There is no Firebase here, so the upload must
    // fail — and a worker that reported success anyway, or failed with a vague
    // message, would be the dangerous outcome. The right behaviour is to fail
    // the job with the real reason, so the queue refunds and the owner knows
    // which variable to set.
    const { uploadPublicMedia } = await import("../src/backend/storage.ts");
    const got = await uploadPublicMedia(Buffer.from("x"), { contentType: "video/mp4", ext: "mp4", nameSeed: "drive" });
    check("uploadPublicMedia returns null with no bucket configured", got === null, String(got));

    const passes = (await import("../src/backend/ffmpeg-recipes.ts")).buildRecipe("trim", { startSec: 0, endSec: 2 });
    // A REAL source URL. The first version of this section left it empty, so the
    // worker failed with "Failed to parse URL from" — and the check asking for
    // "a real, actionable cause" passed on a message that named nothing at all,
    // proving the empty-string path instead of the no-bucket path it claims to.
    const queue = [];
    const st = standIn(queue, source);
    await new Promise((r) => st.server.listen(0, "127.0.0.1", r));
    const port = st.server.address().port;
    queue.push({
      job: {
        id: "vj_nobucket", brandId: "brand_drive", kind: "trim", status: "running",
        sourceUrl: `http://127.0.0.1:${port}/source.mp4`, params: { startSec: 0, endSec: 2 },
        outputUrls: [], chargedAcu: 6, attempts: 1, createdAt: new Date().toISOString(),
      },
      passes,
    });
    const res = await runWorker({
      MW_API_BASE: `http://127.0.0.1:${port}`,
      VIDEO_WORKER_SECRET: SECRET,
      WORKER_EXIT_WHEN_IDLE: "1", WORKER_IDLE_MS: "200", WORKER_IDLE_CLAIMS: "1",
    }, 60_000);
    st.server.close();

    check("the job was reported FAILED, not completed", st.seen.fail >= 1 && st.seen.complete === 0,
      `fail=${st.seen.fail} complete=${st.seen.complete}`);
    const why = st.failed[0]?.error || "";
    // The message must name the ACTUAL missing thing, so the owner knows which
    // variable to set. "Something went wrong" would pass a length check.
    check("the failure names the missing storage bucket", /FIREBASE_STORAGE_BUCKET/.test(why), why.slice(0, 140));
    check("and it confirms the render itself succeeded", /[Rr]endered/.test(why), why.slice(0, 140));
    check("the worker did not claim success", !/completed vj_nobucket/.test(res.out));
  }

  // -------------------------------------------------------------------------
  section(5, "Drain and exit — what makes scaling to zero honest");
  // -------------------------------------------------------------------------
  {
    const st = standIn([], source);
    await new Promise((r) => st.server.listen(0, "127.0.0.1", r));
    const port = st.server.address().port;
    const started = Date.now();
    const res = await runWorker({
      MW_API_BASE: `http://127.0.0.1:${port}`,
      VIDEO_WORKER_SECRET: SECRET,
      WORKER_EXIT_WHEN_IDLE: "1", WORKER_IDLE_MS: "150", WORKER_IDLE_CLAIMS: "2",
    }, 40_000);
    const took = Date.now() - started;
    st.server.close();
    check("an empty queue exits 0", res.code === 0, `exit ${res.code} in ${took}ms`);
    check("it says the queue was empty", /queue empty/.test(res.out));
    check("it claimed more than once before giving up", st.seen.claim >= 2, `${st.seen.claim} claims`);
  }

  // -------------------------------------------------------------------------
  section(6, "Service mode keeps waiting instead of exiting");
  // -------------------------------------------------------------------------
  {
    const st = standIn([], source);
    await new Promise((r) => st.server.listen(0, "127.0.0.1", r));
    const port = st.server.address().port;
    const res = await runWorker({
      MW_API_BASE: `http://127.0.0.1:${port}`,
      VIDEO_WORKER_SECRET: SECRET,
      WORKER_IDLE_MS: "150",
    }, 6_000);
    st.server.close();
    check("without WORKER_EXIT_WHEN_IDLE it does NOT exit", res.timedOut, res.timedOut ? "still running at 6s" : `exited ${res.code}`);
    check("and it kept polling the queue", st.seen.claim >= 3, `${st.seen.claim} claims`);
    check("its startup line names the mode", /long-running service/.test(res.out));
  }

  // -------------------------------------------------------------------------
  section(7, "The studio branch is recognised by passes:null, not by guesswork");
  // -------------------------------------------------------------------------
  {
    const st = standIn([{
      job: {
        id: "vj_studio1", brandId: "brand_drive", kind: "studio_production", status: "running",
        sourceUrl: "", params: {}, outputUrls: [], chargedAcu: 0, attempts: 1,
        createdAt: new Date().toISOString(),
      },
      passes: null, mode: "studio",
    }], source);
    await new Promise((r) => st.server.listen(0, "127.0.0.1", r));
    const port = st.server.address().port;
    const res = await runWorker({
      MW_API_BASE: `http://127.0.0.1:${port}`,
      VIDEO_WORKER_SECRET: SECRET,
      WORKER_EXIT_WHEN_IDLE: "1", WORKER_IDLE_MS: "200", WORKER_IDLE_CLAIMS: "1",
    }, 60_000);
    st.server.close();

    // The job carries no projectId, so the director must never be asked to
    // render it — and the worker must say why rather than throw something
    // unhelpful from deep inside the director.
    check("a studio job with no projectId is failed", st.seen.fail >= 1, `fail=${st.seen.fail}`);
    const why = st.failed[0]?.error || "";
    check("and the reason names the missing projectId", /projectId/.test(why), why.slice(0, 120));
    check("it was never treated as a recipe job", !/ffmpeg exited/.test(res.out));
  }

  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
