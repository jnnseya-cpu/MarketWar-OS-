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
 * TWO STORAGE CASES, BOTH PINNED. §4 proves what happens with NO bucket: the
 * worker renders, then fails the job naming `FIREBASE_STORAGE_BUCKET`, because
 * reporting "rendered but nowhere to put it" is correct and a silent success
 * would not be. §8 proves the other half — the whole vertical, claim through
 * complete, against a stand-in Google Cloud Storage that validates the upload
 * exactly as the real one does (crc32c, md5, the multipart envelope) and only
 * accepts it if the bytes are right.
 *
 * WHAT IS STILL UNVERIFIED HERE: a real Google bucket, its IAM, and whether the
 * returned URL is publicly readable in the wild. A stand-in proves our side of
 * the contract — the right bytes, to the right path, and a correctly formed
 * token URL — not Google's.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";

const SECRET = "drive-secret-" + Math.random().toString(36).slice(2, 10);
let failures = 0;
let proven = 0;

function check(label, cond, detail = "") {
  if (cond) { proven++; console.log(`  ok   ${label}${detail ? ` — ${detail}` : ""}`); }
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

  // -------------------------------------------------------------------------
  section(8, "The whole vertical: claim → fetch → ffmpeg → UPLOAD → complete");
  // -------------------------------------------------------------------------
  {
    // A stand-in Google Cloud Storage that validates an upload the way the real
    // one does. The GCS client computes crc32c over the bytes it sent and
    // compares it with what the server reports; get that wrong and the client
    // DELETES the object and rolls back. So this stand-in cannot wave the upload
    // through — it has to receive the right bytes and account for them.
    const certDir = await mkdtemp(join(tmpdir(), "mw-gcs-"));
    try {
      // A throwaway TLS cert for 127.0.0.1 (the client forces https to the
      // emulator host) and a throwaway RSA key so firebase-admin's cert() parser
      // is satisfied. Both live in a temp dir, are never written to the
      // repository, and authorise nothing anywhere.
      const sh = (args) => new Promise((res, rej) => {
        const c = spawn("openssl", args, { stdio: ["ignore", "ignore", "ignore"] });
        c.on("error", rej);
        c.on("close", (code) => (code === 0 ? res() : rej(new Error(`openssl ${args[0]} exited ${code}`))));
      });
      await sh(["req", "-x509", "-newkey", "rsa:2048", "-keyout", join(certDir, "k.pem"),
        "-out", join(certDir, "c.pem"), "-days", "2", "-nodes",
        "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
      await sh(["genrsa", "-out", join(certDir, "sa.pem"), "2048"]);
      const saKey = (await readFile(join(certDir, "sa.pem"), "utf8")).replace(/\n/g, "\\n");

      const gcs = await import("node:https");
      const { createHash } = await import("node:crypto");

      // CRC-32C (Castagnoli) — what the GCS client validates uploads with.
      const CRC = (() => {
        const t = new Uint32Array(256);
        for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
        return t;
      })();
      const crc32c = (buf) => {
        let crc = 0xffffffff;
        for (let i = 0; i < buf.length; i++) crc = CRC[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
        const out = Buffer.alloc(4); out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0); return out;
      };
      const filePart = (buf, ct) => {
        const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(ct || "");
        if (!m) return Buffer.alloc(0);
        const parts = buf.toString("binary").split(`--${(m[1] || m[2]).trim()}`);
        for (let i = parts.length - 1; i >= 0; i--) {
          const sep = parts[i].indexOf("\r\n\r\n");
          if (sep === -1) continue;
          if (/content-type:\s*application\/json/i.test(parts[i].slice(0, sep))) continue;
          return Buffer.from(parts[i].slice(sep + 4).replace(/\r\n$/, ""), "binary");
        }
        return Buffer.alloc(0);
      };

      const stored = { bytes: 0, path: "", uploads: 0 };
      const gcsServer = gcs.createServer(
        { key: await readFile(join(certDir, "k.pem")), cert: await readFile(join(certDir, "c.pem")) },
        (rq, rs) => {
          const chunks = [];
          rq.on("data", (d) => chunks.push(d));
          rq.on("end", () => {
            const body = Buffer.concat(chunks);
            const reply = (o) => { rs.writeHead(200, { "content-type": "application/json" }); rs.end(JSON.stringify(o)); };
            if (rq.method === "POST" && (rq.url || "").includes("/upload/")) {
              const file = filePart(body, String(rq.headers["content-type"] || ""));
              stored.uploads++; stored.bytes = file.length;
              stored.path = decodeURIComponent(new URL(rq.url, "https://x").searchParams.get("name") || "");
              return reply({
                kind: "storage#object", bucket: "mw-drive-bucket", name: stored.path,
                size: String(file.length), contentType: "video/mp4",
                md5Hash: createHash("md5").update(file).digest("base64"),
                crc32c: crc32c(file).toString("base64"),
                generation: "1", metageneration: "1",
              });
            }
            return reply({ kind: "storage#object", bucket: "mw-drive-bucket", name: stored.path || "x" });
          });
        },
      );
      await new Promise((r) => gcsServer.listen(0, "127.0.0.1", r));
      const gcsPort = gcsServer.address().port;

      const passes = (await import("../src/backend/ffmpeg-recipes.ts")).buildRecipe("trim", { startSec: 1, endSec: 4 });
      const queue = [];
      const st = standIn(queue, source);
      await new Promise((r) => st.server.listen(0, "127.0.0.1", r));
      const port = st.server.address().port;
      queue.push({
        job: {
          id: "vj_full", brandId: "brand_drive", kind: "trim", status: "running",
          sourceUrl: `http://127.0.0.1:${port}/source.mp4`, params: { startSec: 1, endSec: 4 },
          outputUrls: [], chargedAcu: 6, attempts: 1, createdAt: new Date().toISOString(),
        },
        passes,
      });

      const res = await runWorker({
        MW_API_BASE: `http://127.0.0.1:${port}`,
        VIDEO_WORKER_SECRET: SECRET,
        WORKER_EXIT_WHEN_IDLE: "1", WORKER_IDLE_MS: "200", WORKER_IDLE_CLAIMS: "1",
        // Trusting ONE local certificate, which is not the same as disabling
        // verification — the client still verifies, against this cert.
        NODE_EXTRA_CA_CERTS: join(certDir, "c.pem"),
        STORAGE_EMULATOR_HOST: `https://127.0.0.1:${gcsPort}`,
        FIREBASE_STORAGE_BUCKET: "mw-drive-bucket",
        FIREBASE_PROJECT_ID: "mw-drive",
        FIREBASE_CLIENT_EMAIL: "drive@mw-drive.iam.gserviceaccount.com",
        FIREBASE_PRIVATE_KEY: saKey,
      }, 120_000);

      gcsServer.close();
      st.server.close();

      check("the upload reached storage exactly once", stored.uploads === 1, `${stored.uploads} upload(s)`);
      check("the rendered file arrived with bytes in it", stored.bytes > 1000, `${stored.bytes} bytes stored`);
      check("it was stored under the render prefix", stored.path.startsWith("video-render/"), stored.path);
      // THE POINT OF THIS SECTION. Not "it did not crash" — the job was
      // COMPLETED, with a URL, which is the thing a customer is given.
      check("the job was COMPLETED, not failed", st.seen.complete === 1 && st.seen.fail === 0,
        `complete=${st.seen.complete} fail=${st.seen.fail}`);
      const urls = st.completed[0]?.outputUrls || [];
      check("exactly one output URL was reported", urls.length === 1, JSON.stringify(urls).slice(0, 140));
      const url = urls[0] || "";
      check("the URL is a Firebase download-token URL", /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/mw-drive-bucket\/o\//.test(url), url.slice(0, 120));
      check("it carries alt=media and a token, or it would 403", /[?&]alt=media/.test(url) && /[?&]token=[0-9a-f]{8,}/.test(url), url.slice(-60));
      check("the URL points at the object that was actually stored", url.includes(encodeURIComponent(stored.path)), stored.path);
      check("no log line leaked the worker secret or the service-account key", !res.out.includes(SECRET) && !res.out.includes("PRIVATE KEY"));
    } finally {
      await rm(certDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  section(9, "A multi-pass production completes — the worker's ACTUAL call shape");
  // -------------------------------------------------------------------------
  {
    // THE DEFECT THIS EXISTS TO CATCH, found by running it rather than reading
    // it. `produce()` renders in passes and hands off; its restart point decides
    // what is left from the PROJECT RECORD, not from the filesystem. Called with
    // no `workDir` it makes a temp directory and DELETES IT in a `finally` — so
    // pass 1 rendered two scenes, deleted them, and pass 3 died at the assembly
    // with "A rendered scene could not be read back". Every multi-scene
    // production on the worker failed that way, after charging for the scenes
    // that did render.
    //
    // The studio driver never saw it because every call there passes a workDir:
    // the hand-off was proven, but only in the configuration the worker does not
    // use. This section renders a real production the way the worker actually
    // does — small passes, a worker-owned directory — and requires it to finish.
    const { createProject, putScenes, patchProject, getProject } = await import("../src/backend/video-projects.ts");
    const { authorise } = await import("../src/backend/video-budget.ts");
    const { produce } = await import("../src/backend/video-director.ts");
    const { creditAcus } = await import("../src/backend/wallet.ts");
    const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
    const { mkdir } = await import("node:fs/promises");

    const BRAND = "brand_render_node_drive";
    await creditAcus(await walletIdForBrand(BRAND), 20_000);
    const created = await createProject({
      brandId: BRAND, orgId: "org_render_node_drive", title: "Multi-pass",
      mode: "marketing_video", brief: "Five scenes, rendered two at a time, exactly as the worker does it.",
      aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 10, qualityMode: "economy",
    });
    check("a five-scene production was created", Boolean(created.ok && created.project), created.error || "");

    if (created.ok && created.project) {
      const pid = created.project.id;
      await putScenes(pid, BRAND, [0, 1, 2, 3, 4].map((i) => ({
        order: i, objective: `Point ${i + 1}`, description: `Point ${i + 1}`,
        narration: `This is scene number ${i + 1}.`, visualPrompt: `plain card ${i + 1}`,
        cameraMove: "hold", cameraMoveWanted: false, motion: "none", characters: 0,
        speaks: false, graphics: false, physicalInteraction: false,
        targetSeconds: 2, estimatedAcu: 0, assetIds: [], transition: "cut",
      })));
      await authorise(pid, BRAND, 8000);
      await patchProject(pid, BRAND, { state: "PLANNING" });
      await patchProject(pid, BRAND, { state: "QUEUED" });

      // EXACTLY what the worker does: one directory it owns, reused every pass.
      const workDir = join(tmpdir(), `mw-studio-${pid.replace(/[^a-zA-Z0-9_-]/g, "")}`);
      await mkdir(workDir, { recursive: true });

      let outcome = null;
      let passes = 0;
      for (let i = 0; i < 20; i++) {
        passes++;
        outcome = await produce({ brandId: BRAND, projectId: pid, workDir, maxScenes: 2 });
        if (outcome.status !== "rendered_scenes") break;
      }

      check("it took more than one pass, so the hand-off was really exercised", passes >= 3, `${passes} passes`);
      check("THE PRODUCTION COMPLETED", outcome?.status === "completed",
        outcome ? `${outcome.status}: ${String(outcome.message || "").slice(0, 150)}` : "no outcome");
      if (outcome?.status === "completed") {
        // MEASURED AGAINST THE SCENES, not against a window I guessed. A scene's
        // length comes from its NARRATION — read aloud when a voice is connected,
        // estimated from the word count when one is not — never from
        // `targetSeconds`, which is a hint. The first version of this check
        // asserted 8–13s because 5 × 2s "should" be 10, and failed on a correct
        // 13.52s video. The video was right and the instrument was wrong, which
        // is the same mistake as timing an MP3 against the sine it encoded.
        const { listScenes } = await import("../src/backend/video-projects.ts");
        const finalScenes = await listScenes(pid, BRAND);
        const expected = finalScenes.reduce((n, sc) => n + (sc.actualSeconds ?? sc.targetSeconds), 0);
        const probed = await ffprobeSeconds(outcome.outputPath);
        check("the finished file matches the length of the scenes in it",
          Math.abs(probed - expected) < 0.5, `${probed.toFixed(2)}s against ${expected.toFixed(2)}s of scenes`);
        check("and it is a real video, not an empty container", probed > 1, `${probed.toFixed(2)}s`);
        check("quality control ran on it", Boolean(outcome.qc), outcome.qc ? `pass=${outcome.qc.pass}` : "");
      }
      const finished = await getProject(pid, BRAND);
      check("and the project record says COMPLETED", finished?.state === "COMPLETED", String(finished?.state));
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  section(10, "The customer's own path: Produce on a node with no ffmpeg");
  // -------------------------------------------------------------------------
  {
    // THE SHAPE A VERCEL NODE ACTUALLY HAS, which no test had ever used: no
    // ffmpeg, a worker secret set. The route must return 202 QUEUED — not a
    // refusal, and not a charge. This runs in a child process because
    // `FFMPEG_PATH` is read when video-render-local is first imported, and
    // `renderCapability()` caches its probe.
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const probePath = join(dir, "route-probe.mjs");
    await writeFile(probePath, `
import { createProject, putScenes, patchProject, getProject } from ${JSON.stringify(`${root}/src/backend/video-projects.ts`)};
import { authorise } from ${JSON.stringify(`${root}/src/backend/video-budget.ts`)};
import { creditAcus } from ${JSON.stringify(`${root}/src/backend/wallet.ts`)};
import { walletIdForBrand } from ${JSON.stringify(`${root}/src/backend/brand-access.ts`)};
import { renderCapability } from ${JSON.stringify(`${root}/src/backend/video-render-local.ts`)};
const { POST } = await import(${JSON.stringify(`${root}/src/app/api/video/projects/route.ts`)});

const BRAND = "brand_route_probe";
const out = { cap: await renderCapability() };
await creditAcus(await walletIdForBrand(BRAND), 20000);
const created = await createProject({
  brandId: BRAND, orgId: "org_route_probe", title: "Route", mode: "marketing_video",
  brief: "Queued, not refused.", aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 6, qualityMode: "economy",
});
const pid = created.project.id;
await putScenes(pid, BRAND, [0, 1].map((i) => ({
  order: i, objective: "P" + i, description: "P" + i, narration: "Scene " + (i + 1) + ".",
  visualPrompt: "card " + i, cameraMove: "hold", cameraMoveWanted: false, motion: "none",
  characters: 0, speaks: false, graphics: false, physicalInteraction: false,
  targetSeconds: 3, estimatedAcu: 0, assetIds: [], transition: "cut",
})));
await authorise(pid, BRAND, 5000);
await patchProject(pid, BRAND, { state: "PLANNING" });
await patchProject(pid, BRAND, { state: "QUEUED" });

const call = async () => {
  const res = await POST(new Request("https://local/api/video/projects", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "produce", brandId: BRAND, projectId: pid }),
  }));
  return { status: res.status, body: await res.json() };
};
out.first = await call();
out.second = await call();
out.budget = (await getProject(pid, BRAND)).budget;
console.log("PROBE_RESULT " + JSON.stringify(out));
`, "utf8");

    const probe = (env) => new Promise((res) => {
      const c = spawn(process.execPath, ["--import", "tsx", probePath], {
        cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
      });
      let o = "";
      c.stdout.on("data", (d) => { o += d; });
      c.stderr.on("data", (d) => { o += d; });
      c.on("close", () => {
        const m = /PROBE_RESULT (\{.*\})/.exec(o);
        res(m ? JSON.parse(m[1]) : { error: o.slice(-400) });
      });
    });

    const withWorker = await probe({ FFMPEG_PATH: "/nonexistent/ffmpeg", VIDEO_WORKER_SECRET: "probe-secret" });
    check("with no ffmpeg, the capability says 'worker', not 'impossible'",
      withWorker.cap?.canRender === false && withWorker.cap?.via === "worker", JSON.stringify(withWorker.cap || withWorker.error).slice(0, 160));
    check("Produce returns 202 QUEUED, not a refusal", withWorker.first?.status === 202, String(withWorker.first?.status));
    check("and hands back a job id", /^vj_/.test(String(withWorker.first?.body?.jobId || "")), String(withWorker.first?.body?.jobId));
    check("the customer is told nothing has been charged", /charged/i.test(String(withWorker.first?.body?.message || "")), String(withWorker.first?.body?.message || "").slice(0, 90));
    check("NOTHING WAS ACTUALLY CHARGED", withWorker.budget?.actualAcu === 0 && withWorker.budget?.reservedAcu === 0,
      `actual=${withWorker.budget?.actualAcu} reserved=${withWorker.budget?.reservedAcu}`);
    // Pressing Produce twice must not make two jobs: two workers rendering one
    // production would both bill it.
    check("pressing Produce twice returns the SAME job", withWorker.second?.body?.existing === true, JSON.stringify(withWorker.second?.body?.existing));
    check("and it is the same id", withWorker.second?.body?.jobId === withWorker.first?.body?.jobId,
      `${withWorker.first?.body?.jobId} vs ${withWorker.second?.body?.jobId}`);

    const noWorker = await probe({ FFMPEG_PATH: "/nonexistent/ffmpeg", VIDEO_WORKER_SECRET: "" });
    check("with no ffmpeg AND no worker, the capability says 'none'",
      noWorker.cap?.via === "none", JSON.stringify(noWorker.cap || noWorker.error).slice(0, 160));
    check("Produce is refused with 409, not silently queued", noWorker.first?.status === 409, String(noWorker.first?.status));
    check("and the refusal explains itself", String(noWorker.first?.body?.message || "").length > 30, String(noWorker.first?.body?.message || "").slice(0, 120));
    check("still nothing charged when refused", noWorker.budget?.actualAcu === 0, String(noWorker.budget?.actualAcu));
  }

  // -------------------------------------------------------------------------
  section(11, "A container dies mid-production and a DIFFERENT one takes over");
  // -------------------------------------------------------------------------
  {
    // THE LIMITATION §211 RECORDED, now closed. A worker renders some scenes,
    // is charged for them, and dies. A different container re-claims the job.
    // Every scene is still marked `rendered` in the project record, but the
    // scratch disk their segments lived on belonged to the dead container.
    // Before this, the restart point trusted the record, skipped every scene,
    // went to assemble and failed — three times, until the queue refunded the
    // whole production. The customer was made whole and all the work was binned.
    //
    // The money rule being proven here is the one that matters: the customer
    // pays for each scene ONCE. The lost renders are refunded and charged
    // again, so the net is a single charge; we eat the wasted machine time,
    // because the container was ours.
    const { createProject, putScenes, patchProject, getProject, listScenes } =
      await import("../src/backend/video-projects.ts");
    const { authorise } = await import("../src/backend/video-budget.ts");
    const { produce } = await import("../src/backend/video-director.ts");
    const { creditAcus, getWallet } = await import("../src/backend/wallet.ts");
    const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
    const { mkdir, unlink } = await import("node:fs/promises");

    const BRAND = "brand_dead_container";
    const wid = await walletIdForBrand(BRAND);
    await creditAcus(wid, 20_000);
    const created = await createProject({
      brandId: BRAND, orgId: "org_dead_container", title: "Dead container",
      mode: "marketing_video", brief: "The first container renders two scenes and dies.",
      aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 8, qualityMode: "economy",
    });

    if (!created.ok || !created.project) {
      check("a production was created for the dead-container case", false, created.error || "");
    } else {
      const pid = created.project.id;
      await putScenes(pid, BRAND, [0, 1, 2, 3].map((i) => ({
        order: i, objective: `Point ${i + 1}`, description: `Point ${i + 1}`,
        narration: `This is scene number ${i + 1}.`, visualPrompt: `plain card ${i + 1}`,
        cameraMove: "hold", cameraMoveWanted: false, motion: "none", characters: 0,
        speaks: false, graphics: false, physicalInteraction: false,
        targetSeconds: 2, estimatedAcu: 0, assetIds: [], transition: "cut",
      })));
      await authorise(pid, BRAND, 8000);
      await patchProject(pid, BRAND, { state: "PLANNING" });
      await patchProject(pid, BRAND, { state: "QUEUED" });

      // ---- container A: renders two scenes, then dies.
      const dirA = join(tmpdir(), `mw-studio-A-${pid.replace(/[^a-zA-Z0-9_-]/g, "")}`);
      await mkdir(dirA, { recursive: true });
      const first = await produce({ brandId: BRAND, projectId: pid, workDir: dirA, maxScenes: 2 });
      check("container A rendered part of the production and handed off",
        first.status === "rendered_scenes" && first.done === 2, `${first.status} done=${first.done ?? "-"}`);

      const afterA = await getProject(pid, BRAND);
      const chargedByA = afterA?.budget.actualAcu ?? 0;
      check("and was charged for the scenes it rendered", chargedByA > 0, `${chargedByA} ACU`);

      // The container dies. Its scratch disk goes with it — but the project
      // record still says those scenes are rendered.
      const beforeLoss = await listScenes(pid, BRAND);
      const renderedPaths = beforeLoss.filter((sc) => sc.segmentUrl).map((sc) => sc.segmentUrl);
      for (const f of renderedPaths) await unlink(f).catch(() => {});
      const stillClaimed = (await listScenes(pid, BRAND)).filter((sc) => sc.status === "rendered").length;
      check("the record still claims those scenes are rendered, though the files are gone",
        stillClaimed === renderedPaths.length && renderedPaths.length === 2,
        `${stillClaimed} claimed, ${renderedPaths.length} file(s) deleted`);

      // ---- container B: a different machine, a different directory.
      const dirB = join(tmpdir(), `mw-studio-B-${pid.replace(/[^a-zA-Z0-9_-]/g, "")}`);
      await mkdir(dirB, { recursive: true });
      let outcome = null;
      let recovered = null;
      for (let i = 0; i < 20; i++) {
        outcome = await produce({ brandId: BRAND, projectId: pid, workDir: dirB, maxScenes: 2 });
        if (outcome.recovered) recovered = outcome.recovered;
        if (outcome.status !== "rendered_scenes") break;
      }

      check("container B noticed the files were gone and re-rendered them",
        Boolean(recovered && recovered.sceneIds.length === 2),
        recovered ? `${recovered.sceneIds.length} scene(s), ${recovered.refundedAcu} ACU refunded` : "nothing recovered");
      check("THE PRODUCTION COMPLETED instead of failing at the assembly",
        outcome?.status === "completed", `${outcome?.status} — ${String(outcome?.message || "").slice(0, 110)}`);
      check("and it is a real video, not an empty container",
        Number(outcome?.seconds || 0) > 1, `${outcome?.seconds}s`);

      check("the refund was real, not just reported",
        Boolean(recovered && recovered.refundedAcu > 0), `${recovered?.refundedAcu ?? 0} ACU`);
      check("every scene ended up rendered",
        (await listScenes(pid, BRAND)).every((sc) => sc.status === "rendered"), "");

      // ---- THE MONEY, measured against a CONTROL rather than arithmetic.
      //
      // The obvious check — "four scenes should cost 4 × what the first two
      // cost each" — is wrong, and it failed on correct code before being
      // replaced. A re-rendered scene reuses its narration and images from
      // cache, so it genuinely costs less the second time; the economy engine
      // is doing its job. Multiplying one scene's price by four measures my
      // arithmetic, not the platform.
      //
      // What actually has to be true is that OUR failure cost the customer
      // nothing. So render the identical production in one container that never
      // loses anything, and require the recovered one to cost no more.
      const done = await getProject(pid, BRAND);
      const actual = done?.budget.actualAcu ?? 0;

      const CTRL = "brand_dead_container_control";
      const cwid = await walletIdForBrand(CTRL);
      await creditAcus(cwid, 20_000);
      const ctrl = await createProject({
        brandId: CTRL, orgId: "org_dead_container_control", title: "Control",
        mode: "marketing_video", brief: "The first container renders two scenes and dies.",
        aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 8, qualityMode: "economy",
      });
      let control = -1;
      if (ctrl.ok && ctrl.project) {
        const cid = ctrl.project.id;
        await putScenes(cid, CTRL, [0, 1, 2, 3].map((i) => ({
          order: i, objective: `Point ${i + 1}`, description: `Point ${i + 1}`,
          narration: `This is scene number ${i + 1}.`, visualPrompt: `plain card ${i + 1}`,
          cameraMove: "hold", cameraMoveWanted: false, motion: "none", characters: 0,
          speaks: false, graphics: false, physicalInteraction: false,
          targetSeconds: 2, estimatedAcu: 0, assetIds: [], transition: "cut",
        })));
        await authorise(cid, CTRL, 8000);
        await patchProject(cid, CTRL, { state: "PLANNING" });
        await patchProject(cid, CTRL, { state: "QUEUED" });
        const cdir = join(tmpdir(), `mw-studio-C-${cid.replace(/[^a-zA-Z0-9_-]/g, "")}`);
        await mkdir(cdir, { recursive: true });
        let co = null;
        for (let i = 0; i < 20; i++) {
          co = await produce({ brandId: CTRL, projectId: cid, workDir: cdir, maxScenes: 2 });
          if (co.status !== "rendered_scenes") break;
        }
        check("a control production — same scenes, nothing lost — also completed",
          co?.status === "completed", String(co?.status));
        control = (await getProject(cid, CTRL))?.budget.actualAcu ?? -1;
      }

      check("OUR FAILURE COST THE CUSTOMER NOTHING — the recovered production costs no more than the control",
        control > 0 && actual <= control + 2, `${actual} ACU recovered against ${control} ACU control`);

      // ---- AND THE RECOVERY MUST NOT MINT ACUs.
      //
      // The first version of the fix credited the wallet by the lost scene's
      // cost. That is wrong, and this check is what found it: the balance ended
      // 192 ACU ABOVE what had been paid in. `settle()` moves no money — the
      // wallet is debited by `debitAcus`, once per provider call — so a local
      // ffmpeg render takes nothing from the wallet and giving something back
      // for it creates ACUs out of nothing. The ledger is reversed; the wallet
      // is not touched.
      // Compared with the control's wallet, not with a number of my own: every
      // wallet also carries the FREE_SIGNUP_ACUS grant, so "20,000 paid in" is
      // not the balance to expect — the first version of this check read 100 ACU
      // high for that reason alone and said nothing about minting. Both brands
      // were credited the same and both rendered the same scenes with no
      // provider call, so their balances must be IDENTICAL. A recovery that
      // credits the wallet shows up here as the recovered brand being richer.
      const bal = (await getWallet(wid)).balanceAcu;
      const cbal = (await getWallet(cwid)).balanceAcu;
      check("THE RECOVERY MINTED NOTHING — the recovered wallet is not a penny richer than the control's",
        bal === cbal, `recovered ${bal}, control ${cbal}`);
    }
  }

  // -------------------------------------------------------------------------
  section(12, "The storage preflight — the diagnostic itself, tested");
  // -------------------------------------------------------------------------
  {
    // WHY A DIAGNOSTIC NEEDS A TEST MORE THAN THE CODE IT DIAGNOSES. The whole
    // upload path has been proved against a stand-in GCS, and a stand-in can
    // never prove Google's side: not a real bucket, not uniform bucket-level
    // access, and above all not IAM. `preflight-storage` is what the OWNER runs,
    // once, with their own credentials, to close that gap — and a preflight that
    // reports success for the wrong reason is worse than no preflight, because
    // it ends the investigation.
    //
    // So the question here is not "does storage work" (§8 answered that). It is:
    // CAN THE PREFLIGHT TELL A GRANTED PERMISSION FROM A DENIED ONE? If it
    // cannot, it would have told the owner their bucket was ready while the
    // first real production failed at the upload.
    const { startStandInGcs } = await import("./lib/stand-in-gcs.mjs");

    const runPreflight = (env) => new Promise((res) => {
      const c = spawn(process.execPath, ["--import", "tsx", "scripts/preflight-storage.mjs"], {
        cwd: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
        env: {
          ...process.env, ...env,
          FIREBASE_PROJECT_ID: "mw-drive",
          FIREBASE_CLIENT_EMAIL: "drive@mw-drive.iam.gserviceaccount.com",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      c.stdout.on("data", (d) => { out += d; });
      c.stderr.on("data", (d) => { out += d; });
      const t = setTimeout(() => c.kill("SIGKILL"), 180_000);
      c.on("close", (code) => { clearTimeout(t); res({ code, out }); });
    });

    // ---- A bucket with every permission this codebase uses.
    const good = await startStandInGcs({ bucket: "mw-preflight-ok" });
    const goodRun = await runPreflight({ ...good.env, FIREBASE_PRIVATE_KEY: good.certs.saKeyEscaped });
    await good.close();

    check("the preflight finds the bucket", /ok\s+the bucket exists/.test(goodRun.out),
      (/(ok|FAILED)\s+the bucket.*/.exec(goodRun.out) || [""])[0].slice(0, 90));
    for (const perm of ["storage.objects.create", "storage.objects.get", "storage.objects.delete", "storage.objects.list"]) {
      check(`it confirms ${perm}`, new RegExp(`ok\\s+${perm.replace(/\./g, "\\.")}`).test(goodRun.out), "");
    }
    check("it reads uniform bucket-level access off the bucket",
      /uniform bucket-level access is ON/.test(goodRun.out), "");
    // Named explicitly, because the preflight writes TWO objects and the second
    // one is not its own: step 6 runs `probeStorage()`, the platform's liveness
    // probe, which writes `health/storage-probe.txt` and leaves it in place. The
    // first version of these checks asserted "exactly one upload" and failed —
    // correctly — which is how the preflight's own header came to say so.
    const pre = good.log.paths.filter((x) => x.startsWith("preflight/"));
    const probe = good.log.paths.filter((x) => x.startsWith("health/"));
    check("IT ACTUALLY UPLOADED — the preflight's own object reached the bucket",
      pre.length === 1, `${pre.length} preflight object(s): ${pre.join(", ")}`);
    check("under the preflight prefix, not anywhere a customer's files live",
      pre.every((x) => /^preflight\/[0-9a-f]+\.txt$/.test(x)), pre.join(", "));
    check("and the only other write is the platform's own liveness probe, at its fixed path",
      probe.length === 1 && probe[0] === "health/storage-probe.txt", probe.join(", ") || "none");
    check("it read the bytes back and they matched",
      /ok\s+and the bytes read back are identical/.test(goodRun.out), "");
    check("AND IT CLEANED UP AFTER ITSELF — its own object is gone",
      good.log.deleted.some((x) => x.startsWith("preflight/")) && ![...good.objects.keys()].some((x) => x.startsWith("preflight/")),
      `deleted ${good.log.deleted.join(", ") || "nothing"}; left ${[...good.objects.keys()].join(", ") || "nothing"}`);
    check("leaving behind only the liveness probe the header now declares",
      [...good.objects.keys()].every((x) => x === "health/storage-probe.txt"),
      [...good.objects.keys()].join(", ") || "nothing");
    // The header must not promise less than the tool does. This is the claim the
    // three failing checks above forced into being honest.
    check("and the preflight's own header admits to that second object",
      /health\/storage-probe\.txt/.test(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "preflight-storage.mjs"), "utf8")),
      "declared in the file header");
    // The public-URL step reaches firebasestorage.googleapis.com, which a
    // stand-in cannot be. It must therefore FAIL here — and say so accurately
    // rather than passing on the strength of the upload having worked.
    check("and it does NOT claim the public URL works when it could not check it",
      /FAILED\s+the public URL/.test(goodRun.out) || /fetching the public URL failed/.test(goodRun.out),
      "the one step a stand-in cannot stand in for");
    check("no credential appeared in the report",
      !goodRun.out.includes("PRIVATE KEY") && !/token=[0-9a-f]{8,}/.test(goodRun.out),
      "tokens are redacted and keys never printed");

    // ---- THE CHECK THAT MATTERS: a bucket that can read but not write.
    const readOnly = await startStandInGcs({
      bucket: "mw-preflight-readonly",
      grant: ["storage.objects.get", "storage.objects.list"],
    });
    const roRun = await runPreflight({ ...readOnly.env, FIREBASE_PRIVATE_KEY: readOnly.certs.saKeyEscaped });
    await readOnly.close();

    check("A READ-ONLY BUCKET IS CALLED OUT, not waved through",
      /FAILED\s+storage\.objects\.create is NOT granted/.test(roRun.out),
      (/FAILED\s+storage\.objects\.\w+ is NOT granted/.exec(roRun.out) || ["nothing was reported missing"])[0]);
    check("and storage.objects.delete too — the rollback needs it",
      /FAILED\s+storage\.objects\.delete is NOT granted/.test(roRun.out), "");
    check("while the permissions it DOES have are still reported as held",
      /ok\s+storage\.objects\.get/.test(roRun.out), "");
    check("the remedy names the role, not just the permission",
      /roles\/storage\.objectAdmin/.test(roRun.out), "");
    check("and it names why objectViewer is not enough",
      /objectViewer is not enough/.test(roRun.out), "");
    check("the preflight exits NON-ZERO so a script cannot ignore it", roRun.code === 1, `exit ${roRun.code}`);

    // ---- And with nothing configured at all it must refuse, not crash.
    const bare = await runPreflight({
      FIREBASE_STORAGE_BUCKET: "", NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: "",
      FIREBASE_PRIVATE_KEY: "", FIREBASE_CLIENT_EMAIL: "", FIREBASE_PROJECT_ID: "",
      GOOGLE_APPLICATION_CREDENTIALS: "", FIREBASE_SERVICE_ACCOUNT: "",
      STORAGE_EMULATOR_HOST: "",
    });
    check("with nothing configured it names FIREBASE_STORAGE_BUCKET",
      /FAILED\s+FIREBASE_STORAGE_BUCKET is not set/.test(bare.out), "");
    check("and says what that costs — a render finished and thrown away",
      /renders a video and has nowhere to put it/.test(bare.out), "");
    check("exiting 1 rather than crashing", bare.code === 1, `exit ${bare.code}`);
  }

  // The tally in the shape `verify-drivers.mjs` reads, so these checks are
  // COUNTED in the sweep's total rather than reported as "no tally printed" —
  // which reads as a pass while contributing nothing, the exact failure the
  // sweep was fixed for once already.
  console.log(`\n${proven} proven, ${failures} broken`);
  console.log(failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
