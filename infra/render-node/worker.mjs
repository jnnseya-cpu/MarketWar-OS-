#!/usr/bin/env node
/**
 * MarketWar OS — render node.
 *
 * Drains the video job queue that `src/backend/video-jobs.ts` already owns.
 * Vercel functions cannot run FFmpeg (a ~60s ceiling, a read-only filesystem and
 * no persistent process), so the web app ENQUEUES render work and this container
 * claims it, renders it, uploads the result and reports back.
 *
 * It speaks the protocol that `/api/video/jobs` has implemented all along:
 *   claim → progress → complete, or fail, or wait.
 * Nothing in that protocol was invented for this file.
 *
 * TWO KINDS OF WORK, and the difference is the whole design:
 *
 *   - A RECIPE JOB (trim, clips, captions_burn, …) arrives with `passes`: an
 *     array of FFmpeg argument arrays built server-side from the single
 *     definition in `ffmpeg-recipes.ts`. This container does not know what a
 *     trim is; it runs the arguments it is given. A fix to the crop maths ships
 *     without rebuilding this image.
 *
 *   - A STUDIO PRODUCTION arrives with `passes: null` and `mode: "studio"`,
 *     because many scenes and an assembly are not one pass over one source.
 *     This container calls the director — the SAME `produce()` the tests
 *     exercise, already restartable and already billing per scene. It is not
 *     reimplemented here; reimplementing it is how the two would drift.
 *
 * WHY IT RUNS THE APP RATHER THAN A STANDALONE SCRIPT: one codebase, one set of
 * tests, one definition of what a scene render is. The cost is that the image
 * carries the repository and needs the same Firebase service account the web app
 * uses. That is a deliberate trade, documented in README.md.
 *
 * SAFETY. FFmpeg is invoked with an argument ARRAY and never a shell string, so
 * a filename out of a storyboard cannot become a command. Nothing here
 * interpolates job data into a shell.
 */

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const API = (process.env.MW_API_BASE || "").replace(/\/+$/, "");
const SECRET = process.env.VIDEO_WORKER_SECRET || "";
const WORKER_ID = process.env.WORKER_ID || `render-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const IDLE_MS = Number(process.env.WORKER_IDLE_MS || 5000);

/**
 * Drain the queue and EXIT, rather than waiting for more work.
 *
 * THIS IS WHAT MAKES SCALING TO ZERO HONEST. A pull-based worker and a
 * scale-to-zero service are a contradiction: with no instance running, nothing
 * claims the queue, so the work sits there until something else wakes a
 * container — which is the whole job the worker was supposed to be doing. The
 * first draft of the render-host plan recommended both at once and was wrong.
 *
 * With this set the image runs as a scheduled JOB: it starts, renders
 * everything that is waiting, and exits 0. Cloud Scheduler every few minutes
 * then costs nothing while idle and really does scale to zero. The price is
 * queue latency of up to one scheduling interval, which against a render that
 * takes minutes is not a cost worth paying anything to avoid.
 *
 * Left false, it is a long-running service: work starts the moment it is
 * queued, and the instance is billed whether or not anything is waiting.
 */
const EXIT_WHEN_IDLE = /^(1|true|yes)$/i.test(process.env.WORKER_EXIT_WHEN_IDLE || "");

/** How many empty claims in a row before a job-mode worker calls it done. */
const IDLE_CLAIMS_BEFORE_EXIT = Number(process.env.WORKER_IDLE_CLAIMS || 2);
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";

// A production is rendered in passes so one invocation never runs forever; the
// director hands off and we call it again. This is the ceiling on passes for ONE
// claim, not on the work — a job that needs more goes back on the queue.
const MAX_PASSES = Number(process.env.WORKER_MAX_PASSES || 200);

if (!API) fatal("MW_API_BASE is not set. Point it at the platform, e.g. https://www.marketwaros.com");
if (!SECRET) fatal("VIDEO_WORKER_SECRET is not set. It must match the value on the web app exactly.");

function fatal(message) {
  // Never print the secret, or any header carrying it, under any log level.
  console.error(`[render-node] ${message}`);
  process.exit(1);
}

function log(...args) {
  console.log(`[render-node ${WORKER_ID}]`, ...args);
}

/** Talk to the queue. The secret travels in a HEADER, never in the URL. */
async function api(action, payload = {}) {
  const res = await fetch(`${API}/api/video/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-worker-secret": SECRET },
    body: JSON.stringify({ action, workerId: WORKER_ID, ...payload }),
  });
  const text = await res.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text.slice(0, 400) }; }
  if (!res.ok) throw new Error(`${action} failed (${res.status}): ${body.error || body.raw || "no detail"}`);
  return body;
}

/** Run ffmpeg with an argument ARRAY. Never a shell string. */
function runFfmpeg(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    // Keep only the tail: an ffmpeg failure says why in its last lines, and
    // holding the whole log of a long render would grow without limit.
    child.stderr.on("data", (d) => { err = (err + d.toString()).slice(-4000); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.slice(-600)}`))));
  });
}

// ---------------------------------------------------------------------------
// A studio production. The director does the work; this uploads the result.
// ---------------------------------------------------------------------------
async function renderStudioProduction(job) {
  // Imported lazily so a deployment that only ever runs recipe jobs does not pay
  // to load the whole backend, and so a missing service account fails with a
  // clear message at the point it is needed rather than at startup.
  const { produce } = await import("../../src/backend/video-director.ts");
  const { uploadPublicMedia } = await import("../../src/backend/storage.ts");

  const projectId = String(job.params?.projectId || "");
  if (!projectId) throw new Error("A studio job carries no projectId — it cannot be rendered.");

  // ONE STABLE DIRECTORY FOR THE WHOLE PRODUCTION, AND THIS IS NOT A DETAIL.
  //
  // `produce()` renders in passes and hands off; the director's restart point
  // decides what is left from the PROJECT RECORD (`segmentUrl`, `status`), not
  // from the filesystem. Called without a `workDir` it makes its own temp
  // directory AND DELETES IT in a `finally` — so pass 1 would render two scenes,
  // delete them, and pass 3 would fail at the assembly with "A rendered scene
  // could not be read back". Every multi-scene production on this worker would
  // have failed that way, after charging the customer for the scenes that did
  // render.
  //
  // It was not caught by the studio driver because every call there passes a
  // `workDir` — the hand-off was proven, but only in the configuration this
  // worker does not use. §9 of scripts/drive-render-node.mjs now pins the
  // worker's actual call shape so it cannot come back.
  //
  // Named after the project rather than random, so a job re-claimed by the SAME
  // container finds the scenes it already rendered instead of starting again.
  const workDir = join(tmpdir(), `mw-studio-${projectId.replace(/[^a-zA-Z0-9_-]/g, "")}`);
  await mkdir(workDir, { recursive: true });

  // NOTE on failure: this function does NOT clean the work directory up on the
  // way out. A thrown pass, an upload failure or a funds pause all leave the
  // rendered scenes on disk, because they are paid for and a retry that
  // re-rendered them would charge the customer twice. Only a stored, completed
  // production deletes them — see the end of this function.
  let last = null;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    // `narrate: true` because a customer's production is narrated; the director
    // bills each scene as it renders and never beyond the authorised ceiling.
    // `workDir` is OURS, so the director will not delete it between passes.
    last = await produce({ brandId: job.brandId, projectId, narrate: true, workDir });

    if (last.status === "rendered_scenes") {
      // A HAND-OFF, NOT A FAILURE. Report how far along we are and go again.
      const done = last.done || 0;
      const total = done + (last.remaining || 0);
      const pct = total > 0 ? Math.min(95, Math.round((done / total) * 95)) : 5;
      await api("progress", { jobId: job.id, progress: pct }).catch(() => {});
      log(`${job.id}: ${done}/${total} scenes`);
      continue;
    }

    if (last.status === "paused_for_funds") {
      // THE EFFORT LAW. Not a failure and not this worker's problem to retry:
      // the job goes back on the queue with its attempt handed back, and a
      // top-up continues it. THE WORK DIRECTORY IS LEFT IN PLACE: the scenes
      // already rendered are paid for, and deleting them would make the customer
      // pay to render them twice when they top up.
      await api("wait", { jobId: job.id, reason: `waiting for ${last.shortfallAcu} ACUs` });
      log(`${job.id}: waiting for ${last.shortfallAcu} ACUs — requeued, no attempt spent`);
      return { waited: true };
    }

    break;
  }

  if (!last || last.status !== "completed") {
    const why = last ? last.message || last.reason || last.status : "the director returned nothing";
    throw new Error(`Production did not finish: ${why}`);
  }

  // Upload the finished file. Read its size first so an absurd result is caught
  // here rather than by whatever runs out of memory downstream.
  const info = await stat(last.outputPath);
  log(`${job.id}: rendered ${last.seconds?.toFixed?.(2) ?? "?"}s, ${(info.size / 1_000_000).toFixed(1)} MB`);
  const buffer = await readFile(last.outputPath);
  const url = await uploadPublicMedia(buffer, {
    contentType: "video/mp4",
    ext: "mp4",
    keyPrefix: "video-studio",
    nameSeed: `${job.brandId}:${projectId}:${info.size}`,
  });
  if (!url) {
    // The scenes stay on disk: the upload is the only thing that failed, and a
    // retry should not re-render and re-charge a finished production.
    throw new Error("Rendered, but FIREBASE_STORAGE_BUCKET is not configured on this worker, so the file could not be stored.");
  }

  // STORED — now, and only now, the scratch files are safe to remove. Anything
  // earlier would delete work the customer has already paid for.
  await rm(workDir, { recursive: true, force: true }).catch(() => {});
  return { url, qc: last.qc };
}

// ---------------------------------------------------------------------------
// A recipe job. The passes come from the server; we just run them.
// ---------------------------------------------------------------------------
async function renderRecipeJob(job, passes) {
  const dir = await mkdtemp(join(tmpdir(), "mw-render-"));
  try {
    const { uploadPublicMedia } = await import("../../src/backend/storage.ts");
    // THE SUBSTITUTION IS NOT REIMPLEMENTED HERE. `resolveArgs` is the single
    // definition of what $IN, $OUT, $ASSET and $ASSET_ESCAPED mean, shared by
    // this worker and the hosted pipeline. Writing a second one in this file
    // would be a second source of truth for the same concept — and would get it
    // wrong, because $ASSET_ESCAPED appears EMBEDDED inside a filter string
    // (subtitles=…) where element-wise replacement does nothing at all.
    const { resolveArgs, outputFormatFor } = await import("../../src/backend/ffmpeg-recipes.ts");
    const { writeFile } = await import("node:fs/promises");

    // Fetch the source once, by the URL the server gave us.
    const srcPath = join(dir, "source.mp4");
    const srcRes = await fetch(job.sourceUrl);
    if (!srcRes.ok) throw new Error(`Could not fetch the source video (${srcRes.status}).`);
    await writeFile(srcPath, Buffer.from(await srcRes.arrayBuffer()));

    const urls = [];
    for (let i = 0; i < passes.length; i++) {
      const pass = passes[i];

      // A pass may need a SECOND file — a logo, a B-roll clip, a subtitle track.
      // `inlineText` is written out rather than fetched (that is how an SRT
      // arrives). The filename comes from the recipe, never from customer input.
      let assetPath;
      if (pass.asset) {
        assetPath = join(dir, pass.asset.filename);
        if (typeof pass.asset.inlineText === "string") {
          await writeFile(assetPath, pass.asset.inlineText, "utf8");
        } else if (pass.asset.url) {
          const aRes = await fetch(pass.asset.url);
          if (!aRes.ok) throw new Error(`Could not fetch ${pass.asset.filename} (${aRes.status}).`);
          await writeFile(assetPath, Buffer.from(await aRes.arrayBuffer()));
        } else {
          throw new Error(`Pass "${pass.label}" needs ${pass.asset.filename} but carries neither a URL nor inline text.`);
        }
      }

      const args = resolveArgs(pass.args, { input: srcPath, output: join(dir, pass.output), asset: assetPath });
      await runFfmpeg(args, dir);
      await api("progress", { jobId: job.id, progress: Math.round(((i + 1) / passes.length) * 90) }).catch(() => {});

      const buffer = await readFile(join(dir, pass.output));
      // The extension comes from the recipe module, which is the one place that
      // decides whether a pass writes mp4 or webm (bg_remove writes VP9).
      const ext = outputFormatFor(pass);
      const url = await uploadPublicMedia(buffer, {
        contentType: ext === "webm" ? "video/webm" : "video/mp4",
        ext,
        keyPrefix: "video-render",
        nameSeed: `${job.id}:${pass.output}`,
      });
      if (!url) throw new Error("Rendered, but FIREBASE_STORAGE_BUCKET is not configured on this worker.");
      urls.push(url);
    }
    return { urls };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// The loop.
// ---------------------------------------------------------------------------
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  // Finish the job in hand rather than abandoning a render mid-way. A job this
  // worker drops is re-claimable after the queue's stale lease anyway, so the
  // customer never loses the production either way — this just wastes less.
  process.on(sig, () => { log(`${sig} — finishing the current job, then stopping.`); stopping = true; });
}

log(`starting. API ${API}, ffmpeg ${FFMPEG}, mode ${EXIT_WHEN_IDLE ? "drain-and-exit (scheduled job)" : "long-running service"}`);

// ---- CAN THIS FFMPEG ACTUALLY DO THE WORK? Checked BEFORE the first claim.
//
// The Dockerfile has always asserted that "Debian's build has the filter set the
// studio's camera moves need" and nothing checked it. This image gets Debian
// bookworm's FFmpeg 5.1.x; the repository is developed against whatever the
// development box has. A filter present in one and absent in the other renders
// four scenes, CHARGES FOR THEM, and then dies at a filtergraph — which is the
// §211 shape again: working everywhere except where it ships.
//
// A minimal build is the likelier fault than the version: `subtitles` needs
// libass, and an FFmpeg compiled without it reports its version perfectly well
// and fails the moment captions are burnt in.
//
// Refusing here, before claiming anything, is the whole point. A worker that
// discovers this on job three has already taken money for jobs one and two.
{
  const { probeFilters } = await import("../../src/backend/video-render-local.ts");
  const f = await probeFilters();
  if (!f.ok) {
    fatal(
      `This container's FFmpeg cannot do the work, so no job will be claimed. ${f.why} ` +
      `Rebuild the image — the Dockerfile installs Debian's ffmpeg package, which has all of them.`,
    );
  }
  log(`ffmpeg has all ${f.checked} filters the studio uses`);
}

let idleClaims = 0;
let rendered = 0;

while (!stopping) {
  let job = null;
  try {
    const claimed = await api("claim");
    job = claimed.job;
    if (!job) {
      idleClaims++;
      if (EXIT_WHEN_IDLE && idleClaims >= IDLE_CLAIMS_BEFORE_EXIT) {
        // More than one empty claim before exiting, because a job that another
        // worker is finishing right now may put nothing in the queue for a
        // moment and then nothing more — but a production whose next pass is
        // about to be queued would be left waiting a whole interval.
        log(`queue empty after ${rendered} job(s) — exiting.`);
        break;
      }
      await new Promise((r) => setTimeout(r, IDLE_MS));
      continue;
    }
    idleClaims = 0;

    log(`claimed ${job.id} (${job.kind})`);
    const started = Date.now();

    if (claimed.mode === "studio" || claimed.passes === null) {
      const out = await renderStudioProduction(job);
      if (out.waited) continue;
      await api("complete", { jobId: job.id, outputUrls: [out.url] });
    } else {
      const out = await renderRecipeJob(job, claimed.passes);
      await api("complete", { jobId: job.id, outputUrls: out.urls });
    }

    rendered++;
    log(`completed ${job.id} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log(`ERROR ${job?.id || "(no job)"}: ${message}`);
    if (job?.id) {
      // Tell the queue, so the customer is refunded on the third strike rather
      // than left with a job that silently stopped. A failure to report is
      // itself only logged: the stale lease will reclaim the job.
      await api("fail", { jobId: job.id, error: message }).catch((e2) => log(`could not report the failure: ${e2.message}`));
    } else {
      // Claiming itself failed — usually the API is unreachable or the secret
      // does not match. Back off rather than hammering it.
      await new Promise((r) => setTimeout(r, Math.max(IDLE_MS, 15_000)));
    }
  }
}

log(`stopped after ${rendered} job(s).`);
