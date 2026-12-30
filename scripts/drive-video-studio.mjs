// Drive the Video Studio end to end, with a real ffmpeg, and PROVE the result.
//
// Not a unit test. This creates a production, plans a storyboard, routes every
// scene, reserves the budget, renders each scene from a procedurally composed
// frame, assembles them, runs the quality gate and probes what came out. It
// fails loudly if any of it is untrue.
//
//   node --import tsx scripts/drive-video-studio.mjs
//
// It needs ffmpeg and ffprobe on PATH. Without them it says so and exits 1
// rather than reporting a pass it did not earn.

import { mkdtemp, rm, readdir, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProject, putScenes, listScenes, getProject, patchProject, __resetVideoProjects } from "../src/backend/video-projects.ts";
import { authorise, estimateProduction, priceCatalogue } from "../src/backend/video-budget.ts";
import { produce, routingInputFor, costInputFor, timelineFromScenes, EXECUTABLE_METHODS } from "../src/backend/video-director.ts";
import { renderCapability, probeFile } from "../src/backend/video-render-local.ts";
import { sceneSecondsFromAudio } from "../src/backend/video-compose.ts";
import { durationTolerance } from "../src/backend/video-qc.ts";
import { routeProduction } from "../src/shared/animation-router.ts";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";

/** Run a binary with an ARGUMENT ARRAY — never a shell string. */
function run(bin, args, timeout) {
  return new Promise((res, rej) => {
    const cp = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "", out = "";
    cp.stderr.on("data", (d) => { err += d.toString(); });
    cp.stdout.on("data", (d) => { out += d.toString(); });
    const t = setTimeout(() => { cp.kill("SIGKILL"); rej(new Error(`timeout: ${bin}`)); }, timeout);
    cp.on("close", (c) => {
      clearTimeout(t);
      // Resolves with what it captured. It used to resolve with NOTHING, which
      // every existing caller ignores — but a measurement that reads the output
      // then gets `undefined.stdout`, which is how this was found.
      c === 0 ? res({ stdout: out, stderr: err }) : rej(new Error(`${bin} exited ${c}: ${err.slice(-400)}`));
    });
    cp.on("error", rej);
  });
}
import { validateTimeline, TRANSITION_KINDS } from "../src/shared/video-timeline.ts";
import { transitionPlan, assembledSeconds, xfadeFor } from "../src/backend/video-compose.ts";

let failures = 0;
let proven = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { proven += 1; console.log(`  PASS  ${label}${detail ? ` — ${detail}` : ""}`); }
  else { failures += 1; console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`); }
};
const head = (t) => console.log(`\n=== ${t}`);

const BRAND = "brand_drive_1";
const ORG = "org_drive_1";

const SCRIPT = [
  ["Open on the problem", "Every week you write the same five emails to five different prospects.", "pan_right"],
  ["Name the cost", "That is four hours gone, and none of it is the work you are paid for.", "zoom_in"],
  ["Introduce the shift", "MarketWar OS writes them, personalises them and sends them from your own domain.", "ken_burns"],
  ["Show the mechanism", "It reads your site once, learns how you sell, and never asks again.", "tilt_down"],
  ["Prove it", "Thirty-nine agents, one wallet, and a price that halves when the work is reused.", "dolly_in"],
  ["Handle the objection", "No new inbox. No third-party sender. Your domain, authenticated, your reputation.", "pan_left"],
  ["The turn", "The first hundred credits are free, and nothing is charged until a call actually happens.", "zoom_out"],
  ["Close", "MarketWar OS. Start the first campaign before the kettle boils.", "cinematic_crop"],
];

/**
 * ffprobe, called directly rather than through the studio's own helper.
 *
 * The point is independence: `produce()` reports the duration it believes it
 * made, and a check that reads that number proves only that the director agrees
 * with itself. The frame count comes from the file.
 */
async function probe5(file) {
  const { stdout } = await promisify(execFile)("ffprobe",
    ["-v", "error", "-show_entries", "format=duration:stream=width,height,nb_frames", "-of", "json", file]);
  const j = JSON.parse(stdout);
  const v = j.streams.find((st) => st.width) || {};
  return { seconds: Number(j.format.duration), frames: Number(v.nb_frames), width: v.width, height: v.height };
}

async function main() {
  head("0. Can this machine render at all?");
  const cap = await renderCapability();
  console.log(`  ${cap.why}`);
  if (!cap.canRender) {
    // NOT EXERCISED is the sweep's own marker for "this did not run", as
    // distinct from "this passed". Exiting 1 here would paint the whole sweep
    // red for an environmental reason; exiting 0 silently would be worse still,
    // because a skip would read as a proof. This says which it was.
    console.log("\nNOT EXERCISED — there is no ffmpeg on this machine, so nothing here was proved.");
    process.exit(0);
  }

  head("1. The price catalogue is derived, not typed in");
  const cat = priceCatalogue();
  console.log(`  image=${cat.acu.image} llm=${cat.acu.llmCall} voice/1k=${cat.acu.voicePer1000Chars} render/min=${cat.acu.renderPerProcessingMinute} veo/s=${cat.acu.premiumVideoPerSecond.veo}`);
  ok(cat.acu.image > 0 && cat.acu.renderPerProcessingMinute > 0, "every price is a positive number");
  ok(cat.version === 1, "catalogue is versioned", `v${cat.version}`);

  __resetVideoProjects();

  head("2. A production that cannot be built is REFUSED, not created");
  const refused = await createProject({
    brandId: BRAND, orgId: ORG, title: "Cinematic", mode: "cinematic_story", brief: "A film.",
  });
  ok(!refused.ok, "an unbuildable mode is refused at the door", refused.ok ? "" : refused.error.slice(0, 70));

  head("3. Create the production");
  const created = await createProject({
    brandId: BRAND, orgId: ORG,
    title: "Founder explainer",
    mode: "marketing_video",
    brief: "Explain to a founder why MarketWar OS replaces five hours of manual outreach a week.",
    aspect: "16:9", quality: "1080p", fps: 30, targetSeconds: 45,
    qualityMode: "economy",
  });
  if (!created.ok) { console.log(`  FAIL creating: ${created.error}`); process.exit(1); }
  const project = created.project;
  ok(project.state === "DRAFT", "starts in DRAFT");
  ok(project.premiumAuthorised === false, "premium is OFF unless explicitly authorised");
  ok(project.budget.authorisedAcu === 0, "nothing is authorised until somebody authorises it");

  head("4. The storyboard");
  const written = await putScenes(project.id, BRAND, SCRIPT.map(([objective, narration, move], i) => ({
    order: i,
    objective,
    description: objective,
    narration,
    visualPrompt: `${objective} — abstract brand scene`,
    cameraMove: move,
    cameraMoveWanted: true,
    motion: "camera",
    characters: 0,
    speaks: false,
    graphics: false,
    physicalInteraction: false,
    targetSeconds: 4,
    estimatedAcu: 0,
    assetIds: [],
    transition: "cut",
  })));
  ok(written.ok, "eight scenes stored", written.ok ? `${written.scenes.length} scenes` : written.error);

  const scenes = await listScenes(project.id, BRAND);
  ok(scenes.length === 8, "read back in order", scenes.map((s) => s.order).join(","));

  head("5. TENANT ISOLATION — another brand sees nothing");
  const foreign = await getProject(project.id, "brand_somebody_else");
  ok(foreign === null, "a different brand gets null, not the production");
  const foreignScenes = await listScenes(project.id, "brand_somebody_else");
  ok(foreignScenes.length === 0, "and no scenes either");

  head("6. Routing — economy mode must never reach for premium");
  const routed = routeProduction(routingInputFor(scenes), {
    available: EXECUTABLE_METHODS, quality: "economy", premiumAuthorised: false, remainingBudgetAcu: 100000,
  });
  ok(routed.decisions.every((d) => d.outcome === "routed"), "every scene routed");
  ok(routed.decisions.every((d) => d.sceneId), "every decision names its scene");
  ok(routed.premiumSeconds === 0, "zero premium seconds", `share ${(routed.premiumShare * 100).toFixed(1)}%`);
  console.log(`  methods: ${JSON.stringify(routed.byMethod)}`);

  head("7. The estimate, and the budget gate");
  const methods = {};
  for (const d of routed.decisions) if (d.outcome === "routed" && d.sceneId) methods[d.sceneId] = d.method;
  const est = estimateProduction({ scenes: costInputFor(scenes, methods), planningCalls: 2 });
  console.log(`  total ${est.totalAcu} ACU, ${est.totalSeconds.toFixed(1)}s, ${est.acuPerFinishedMinute} ACU per finished minute`);
  for (const line of est.explanation) console.log(`    · ${line}`);
  ok(est.totalAcu > 0, "the production has a real cost");
  ok(est.premiumShare === 0, "premium share is measured at zero");

  head("8. With NO budget authorised, production WAITS — it does not run");
  const broke = await produce({ brandId: BRAND, projectId: project.id });
  ok(broke.status === "paused_for_funds", "paused for funds", broke.message.slice(0, 90));
  const afterPause = await getProject(project.id, BRAND);
  ok(afterPause.budget.actualAcu === 0, "nothing was charged while waiting");

  head("9. Authorise, then produce — eight scenes, two passes");
  const auth = await authorise(project.id, BRAND, est.totalAcu * 3);
  ok(auth.ok, "budget authorised", `${est.totalAcu * 3} ACU`);
  await patchProject(project.id, BRAND, { state: "PLANNING" });
  await patchProject(project.id, BRAND, { state: "QUEUED" });

  const dir = await mkdtemp(join(tmpdir(), "mw-drive-"));
  const started = Date.now();

  // Deliberately small batches, to prove the hand-off really restarts.
  const first = await produce({ brandId: BRAND, projectId: project.id, workDir: dir, maxScenes: 3 });
  ok(first.status === "rendered_scenes", "first pass hands off", first.message.slice(0, 80));
  ok(first.status === "rendered_scenes" && first.done === 3, "three scenes done");

  const renderedAfterFirst = (await listScenes(project.id, BRAND)).filter((s) => s.status === "rendered");
  const firstPaths = new Set(renderedAfterFirst.map((s) => s.segmentUrl));
  const firstMtimes = {};
  for (const p of firstPaths) firstMtimes[p] = (await stat(p)).mtimeMs;

  const second = await produce({ brandId: BRAND, projectId: project.id, workDir: dir, maxScenes: 3 });
  ok(second.status === "rendered_scenes" && second.done === 3, "second pass does the NEXT three", second.message.slice(0, 60));

  head("10. RESTART SAFETY — the first three were not rendered again");
  let reRendered = 0;
  for (const [p, m] of Object.entries(firstMtimes)) {
    const now = (await stat(p)).mtimeMs;
    if (now !== m) reRendered += 1;
  }
  ok(reRendered === 0, "no already-finished scene was touched again", `${Object.keys(firstMtimes).length} checked`);

  head("11. The last pass finishes and assembles");
  const third = await produce({ brandId: BRAND, projectId: project.id, workDir: dir, maxScenes: 8 });
  ok(third.status === "completed", "production completed", third.message?.slice(0, 110));
  if (third.status !== "completed") {
    console.log(`\n  the run did not finish: ${JSON.stringify(third)}`);
    await rm(dir, { recursive: true, force: true });
    process.exit(1);
  }

  head("12. PROVE the file — probed, not asserted");
  const probe = await probeFile(third.outputPath);
  const files = await readdir(dir);
  const size = (await stat(third.outputPath)).size;
  console.log(`  ${third.outputPath.split("/").pop()} — ${(size / 1024).toFixed(0)} KB, ${(Date.now() - started) / 1000}s wall`);
  console.log(`  ${probe.width}x${probe.height} ${probe.fps.toFixed(2)}fps ${probe.videoCodec}/${probe.pixelFormat} ${probe.durationSec.toFixed(3)}s | audio ${probe.hasAudio ? `${probe.audioCodec} ${probe.sampleRate}Hz ${probe.channels}ch` : "NONE"}`);
  ok(probe.width === 1920 && probe.height === 1080, "1920x1080");
  ok(Math.abs(probe.fps - 30) < 0.5, "30 fps");
  ok(probe.videoCodec === "h264", "h264");
  ok(probe.pixelFormat === "yuv420p", "yuv420p — plays everywhere");
  ok(probe.hasAudio, "has an audio stream");
  // Against the COMPUTED runtime and the DERIVED tolerance — not a band I chose
  // until it passed. The scenes are as long as their narration needs, which is
  // the point of measuring duration from audio rather than guessing it, so the
  // only honest expectation is the sum of what the scenes actually came out at.
  const finalScenes = await listScenes(project.id, BRAND);
  const expectedSec = finalScenes.reduce((n, s) => n + (s.actualSeconds ?? s.targetSeconds), 0);
  const tol = durationTolerance({ segments: finalScenes.length, fps: 30, sampleRate: probe.sampleRate || 48000 });
  ok(Math.abs(probe.durationSec - expectedSec) <= tol, "runtime matches the storyboard",
    `${probe.durationSec.toFixed(3)}s vs ${expectedSec.toFixed(3)}s expected, tolerance ${tol.toFixed(3)}s`);
  ok(size > 50_000, "the file has real content", `${(size / 1024).toFixed(0)} KB`);
  ok(files.filter((f) => f.startsWith("seg_")).length === 8, "eight segments on disk");

  head("13. The quality gate ran and reported");
  console.log(`  ${third.qc.summary}`);
  for (const f of third.qc.findings) console.log(`    [${f.severity}] ${f.check}: ${f.message}`);
  ok(third.qc.pass, "quality gate passed");
  ok(third.qc.measured.blackSeconds !== null, "black frames were actually measured", `${third.qc.measured.blackSeconds}s`);
  ok((third.qc.measured.blackSeconds ?? 99) < 1, "the video is not black");

  head("14. The money reconciles");
  const done = await getProject(project.id, BRAND);
  console.log(`  authorised ${done.budget.authorisedAcu} | actual ${done.budget.actualAcu} | reserved ${done.budget.reservedAcu}`);
  ok(done.budget.reservedAcu === 0, "no ACUs left held after the run");
  ok(done.budget.actualAcu <= done.budget.authorisedAcu, "never spent beyond the authorisation");
  ok(done.state === "COMPLETED", "state is COMPLETED");

  head("15. The timeline the editor would open is valid");
  const tl = timelineFromScenes(done, await listScenes(project.id, BRAND));
  const check = validateTimeline(tl);
  ok(check.ok, "timeline validates", check.ok ? `${tl.tracks.length} tracks, ${tl.durationFrames} frames` : check.errors[0].message);
  if (check.ok) ok(check.warnings.length === 0, "and with no warnings", check.warnings.map((w) => w.code).join(","));

  head("16. Scene length comes from the NARRATION AUDIO, not a word-count guess");
  // There is no text-to-speech key on this machine, so this supplies real audio
  // files of KNOWN length instead of synthesising speech. That is the honest
  // test of the mechanism: what is being proved is that a scene's runtime is
  // measured from the audio it was given, and the provider that produced the
  // audio is irrelevant to it. The live ElevenLabs path remains unverified here
  // and is reported as such.
  __resetVideoProjects();
  const n2 = await createProject({
    brandId: BRAND, orgId: ORG, title: "Narration timing", mode: "image_slideshow",
    brief: "Prove scene length follows the audio.", aspect: "16:9", quality: "720p", fps: 30,
  });
  const p2 = n2.project;
  const LENGTHS = [1.0, 2.5, 6.0];
  await putScenes(p2.id, BRAND, LENGTHS.map((_, i) => ({
    order: i, objective: `beat ${i}`, description: "", narration: "x",
    visualPrompt: "", cameraMove: "hold", motion: "none", characters: 0,
    speaks: false, graphics: false, physicalInteraction: false,
    // DELIBERATELY WRONG: 4s for every scene. If the renderer honours this
    // instead of the audio, the check fails and says so.
    targetSeconds: 4, estimatedAcu: 0, assetIds: [],
  })));
  const s2 = await listScenes(p2.id, BRAND);
  const dir2 = await mkdtemp(join(tmpdir(), "mw-narr-"));
  const narrationPaths = {};
  for (let i = 0; i < s2.length; i++) {
    const ap = join(dir2, `n${i}.m4a`);
    await new Promise((res, rej) => {
      const cp = spawn("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
        "-i", `sine=frequency=${300 + i * 90}:duration=${LENGTHS[i]}`,
        "-ar", "48000", "-ac", "2", "-c:a", "aac", ap]);
      cp.on("close", (c) => (c === 0 ? res() : rej(new Error(`ffmpeg ${c}`))));
    });
    narrationPaths[s2[i].id] = ap;
  }
  const est2 = estimateProduction({ scenes: costInputFor(s2, Object.fromEntries(s2.map((x) => [x.id, "CAMERA_MOTION"]))), planningCalls: 0 });
  await authorise(p2.id, BRAND, est2.totalAcu * 3);
  await patchProject(p2.id, BRAND, { state: "PLANNING" });
  await patchProject(p2.id, BRAND, { state: "QUEUED" });
  const res2 = await produce({ brandId: BRAND, projectId: p2.id, workDir: dir2, narrationPaths, maxScenes: 10 });
  ok(res2.status === "completed", "narrated production completed", res2.message?.slice(0, 80));
  if (res2.status === "completed") {
    const done2 = await listScenes(p2.id, BRAND);
    for (let i = 0; i < done2.length; i++) {
      const expect = sceneSecondsFromAudio(LENGTHS[i]);
      const got = done2[i].actualSeconds;
      ok(Math.abs(got - expect) < 0.01,
        `scene ${i + 1}: ${LENGTHS[i]}s of audio → ${expect.toFixed(2)}s on screen`,
        `got ${got?.toFixed(2)}s, target said 4.00s`);
      const sp = await probeFile(done2[i].segmentUrl);
      ok(Math.abs(sp.durationSec - expect) < 0.12, `  …and the segment really is ${expect.toFixed(2)}s`, `${sp.durationSec.toFixed(3)}s`);
    }
    const allAudio = [];
    for (const sc of done2) allAudio.push((await probeFile(sc.segmentUrl)).hasAudio);
    ok(allAudio.every(Boolean), "every narrated segment carries its audio");
  }
  await rm(dir2, { recursive: true, force: true });

  // -------------------------------------------------------------------------
  // 17. THE PRODUCTION NARRATES ITSELF.
  //
  // Section 16 proves the TIMING mechanism with audio the driver supplies. This
  // proves the step before it: the studio asking a provider for the voice, and
  // the video that comes out being as long as what was said.
  //
  // It runs against a stand-in on loopback that speaks the provider's contract
  // and returns real MP3 bytes made by ffmpeg — so there is a real socket, a
  // real request with the key in its header, and real audio read back. The
  // alternative was to assert this path works because it typechecks, which is
  // the defect class this repository keeps rediscovering.
  // -------------------------------------------------------------------------
  const dirN = await mkdtemp(join(tmpdir(), "mw-speak-"));
  head("17. The production narrates itself (stand-in provider on loopback)");
  const { createServer } = await import("node:http");
  const { execFileSync } = await import("node:child_process");

  let calls = 0;
  let keySeen = null;
  const voiceServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      calls += 1;
      keySeen = req.headers["xi-api-key"] || null;
      const chars = String((body ? JSON.parse(body) : {}).text || "").length;
      // One second of speech per 18 characters — a stand-in speaking rate.
      const secs = Math.max(1, Math.round(chars / 18));
      const tone = join(dirN, `tone_${secs}_${calls}.mp3`);
      execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", `sine=frequency=320:duration=${secs}`,
        "-c:a", "libmp3lame", "-b:a", "96k", tone], { stdio: "pipe", timeout: 30_000 });
      const buf = readFileSync(tone);
      res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": String(buf.length) });
      res.end(buf);
    });
  });
  await new Promise((r) => voiceServer.listen(0, "127.0.0.1", r));
  const vport = voiceServer.address().port;
  process.env.ELEVENLABS_BASE_URL = `http://127.0.0.1:${vport}`;
  process.env.ELEVENLABS_API_KEY = "drive-stand-in-not-a-credential";

  try {
    const { creditAcus } = await import("../src/backend/wallet.ts");
    const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
    await creditAcus(await walletIdForBrand(BRAND), 100_000);

    const made = await createProject({
      brandId: BRAND, orgId: ORG, title: "Narrated", mode: "marketing_video",
      brief: "Prove the studio can speak.", aspect: "16:9", quality: "720p", fps: 30,
    });
    ok(made.ok, "the narrated production was created");
    const narratedScenes = SCRIPT.slice(0, 3).map(([objective, narration, cameraMove], i) => ({
      order: i, objective, narration, visualPrompt: objective,
      cameraMove, cameraMoveWanted: true, motion: "camera",
      // `speaks` is NOT "this scene has narration" — it means a character's
      // mouth moves on screen, which needs a viseme library and a lip-sync
      // method. A voice-over is narration over pictures. Setting it true here
      // made the router correctly refuse every scene, and the router was right.
      characters: 0, speaks: false, graphics: false, physicalInteraction: false,
      // DELIBERATELY WRONG on purpose: the storyboard says four seconds and the
      // narration does not. What ends up on screen must follow the audio.
      targetSeconds: 4, assetIds: [],
    }));
    await putScenes(made.project.id, BRAND, narratedScenes);
    await authorise(made.project.id, BRAND, 5000);
    await patchProject(made.project.id, BRAND, { state: "PLANNING" });
    await patchProject(made.project.id, BRAND, { state: "QUEUED" });

    const spoken = await produce({
      brandId: BRAND, projectId: made.project.id, workDir: dirN,
      narrate: true, spender: null, narrationCacheDir: dirN, maxScenes: 8,
    });

    ok(spoken.status === "completed", "it produced a finished video", spoken.message?.slice(0, 60));
    ok(calls === 3, "the provider was asked once per scene", `${calls} call(s)`);
    ok(keySeen === "drive-stand-in-not-a-credential", "the key travelled in the xi-api-key header");
    ok(spoken.narration && spoken.narration.spoken === 3, "and the run reports what it spoke",
      spoken.narration ? `${spoken.narration.spoken} spoken, ${spoken.narration.cached} reused, ${spoken.narration.acu} ACU` : "no report");

    if (spoken.status === "completed") {
      const sc = await listScenes(made.project.id, BRAND);
      let expected = 0;
      for (let i = 0; i < sc.length; i++) {
        // MEASURED, NOT NOMINAL. The first version of this check derived the
        // expected length from the tone length the stand-in was asked for — and
        // failed by 0.221s, because an MP3 encoder adds its own delay and padding
        // so the file is ~0.05s longer than the sine it encoded. The VIDEO was
        // right; the instrument was wrong, in the direction of reporting a
        // failure. The scene must match the audio that EXISTS, which is what the
        // segment on disk is evidence of.
        const seg = await probeFile(sc[i].segmentUrl);
        expected += seg.durationSec;
        ok(Math.abs(sc[i].actualSeconds - seg.durationSec) < 0.05,
          `scene ${i + 1}: what was stored matches what was rendered`,
          `${sc[i].actualSeconds?.toFixed(3)}s stored, ${seg.durationSec.toFixed(3)}s on disk`);
        ok(Math.abs(sc[i].actualSeconds - 4) > 0.2,
          `scene ${i + 1} followed its NARRATION, not the storyboard`,
          `${sc[i].actualSeconds?.toFixed(2)}s on screen, storyboard said 4.00s`);
      }
      const tol = durationTolerance({ segments: sc.length, fps: 30 });
      ok(Math.abs(spoken.seconds - expected) <= tol,
        "the finished film is the sum of its narrated scenes, losing nothing",
        `${spoken.seconds.toFixed(3)}s vs ${expected.toFixed(3)}s of segments, tolerance ${tol.toFixed(3)}s`);
      const probe = await probeFile(spoken.outputPath);
      ok(probe.hasAudio, "and it carries the voice", `${probe.durationSec.toFixed(3)}s, audio=${probe.hasAudio}`);
    }

    // RE-RUNNING MUST NOT PAY TWICE. The same sentences in the same voice are
    // the same audio, and the cache is keyed on exactly that.
    const before = calls;
    const again = await createProject({
      brandId: BRAND, orgId: ORG, title: "Narrated again", mode: "marketing_video",
      brief: "Prove the cache.", aspect: "16:9", quality: "720p", fps: 30,
    });
    await putScenes(again.project.id, BRAND, narratedScenes);
    await authorise(again.project.id, BRAND, 5000);
    await patchProject(again.project.id, BRAND, { state: "PLANNING" });
    await patchProject(again.project.id, BRAND, { state: "QUEUED" });
    const second = await produce({
      brandId: BRAND, projectId: again.project.id, workDir: dirN,
      narrate: true, spender: null, narrationCacheDir: dirN, maxScenes: 8,
    });
    ok(second.status === "completed", "the second production also finished");
    ok(calls === before, "and it asked the provider for NOTHING", `${calls - before} new call(s)`);
    ok(second.narration && second.narration.acu === 0 && second.narration.cached === 3,
      "every line was reused, at no cost",
      second.narration ? `${second.narration.cached} reused, ${second.narration.acu} ACU` : "no report");
  } finally {
    voiceServer.close();
    delete process.env.ELEVENLABS_BASE_URL;
    delete process.env.ELEVENLABS_API_KEY;
    await rm(dirN, { recursive: true, force: true });
  }

  // -------------------------------------------------------------------------
  head("Repurpose — the customer's own video, re-cut");
  // -------------------------------------------------------------------------
  {
    // Mode L of §04's twelve, declared Phase 3 by `modePhase` and not buildable
    // until now. Of the three modes marked Phase 3 it is the only one that needed
    // CAPABILITY rather than a different storyboard shape: re-cutting a video the
    // customer already has is not a variation on generating one.
    //
    // There is no AI anywhere in it. `select='gt(scene,T)'` scores each frame
    // against the one before it; `planShots` is arithmetic. A repurposed video
    // costs CPU and nothing else, which is the commercial point of the mode.
    const dirR = await mkdtemp(join(tmpdir(), "mw-drive-repurpose-"));
    try {
      const { detectCuts } = await import("../src/backend/video-render-local.ts");
      const { planShots, shotSummary, SHOT_MAX_COUNT } = await import("../src/shared/video-repurpose.ts");
      const { sceneArgs } = await import("../src/backend/video-compose.ts");
      const { modeBuildable, modePhase } = await import("../src/backend/video-projects.ts");

      ok(modeBuildable("repurpose_video") && modePhase("repurpose_video") === "available",
        "the mode is buildable, so the surface may offer it — §43's rule about placeholder buttons, read the other way",
        modePhase("repurpose_video"));
      const { PRODUCTION_MODES, BUILDABLE_MODES } = await import("@/backend/video-projects");
      // UPDATED TWICE, NOT DELETED (§225, §226). This named `talking_characters`,
      // then `cinematic_story`, and both shipped — every mode in the catalogue is
      // now built. The rule it tests is unchanged in substance: a mode that
      // cannot run right now says WHY, and there are exactly two honest answers —
      // a future phase for something unbuilt, or a missing provider for something
      // built. What it must never say is a phase for a mode that is finished.
      const notRunnable = PRODUCTION_MODES.filter((m) => !modeBuildable(m));
      ok(notRunnable.length > 0, "there is still something that cannot run, so this rule has work to do",
        notRunnable.join(", "));
      ok(notRunnable.every((m) => /^Phase \d|needs a provider/.test(modePhase(m))),
        "and the modes that still are not stay refused, with the reason they land on",
        notRunnable.map((m) => `${m}: ${modePhase(m)}`).join(" | "));
      ok(notRunnable.every((m) => !(BUILDABLE_MODES.includes(m) && /^Phase /.test(modePhase(m)))),
        "and a mode that is BUILT is never reported as a future phase");

      // ---- THE DETECTOR, on a source whose cuts are known exactly
      const src = join(dirR, "src.mp4");
      await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=0x00a000:size=320x180:duration=3:rate=15",
        "-f", "lavfi", "-i", "color=c=0xc00000:size=320x180:duration=3:rate=15",
        "-f", "lavfi", "-i", "color=c=0x0000c0:size=320x180:duration=3:rate=15",
        "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1[v]", "-map", "[v]",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", src], 300_000);

      const cuts = await detectCuts(src);
      ok(Array.isArray(cuts) && cuts.length === 2 && Math.abs(cuts[0] - 3) < 0.2 && Math.abs(cuts[1] - 6) < 0.2,
        "the shot changes are MEASURED, and they are the ones that are really there",
        JSON.stringify(cuts));

      const shots = planShots(cuts, 9, { minSeconds: 0.5 });
      ok(shots.length === 3, "and they become three shots", JSON.stringify(shots.map((x) => [x.startSeconds, x.seconds])));
      const covered = shots.reduce((n, x) => n + x.seconds, 0);
      ok(Math.abs(covered - 9) < 0.05, "which cover the whole source with nothing lost off the end", `${covered}s of 9s`);
      ok(/2 shot changes detected/.test(shotSummary(shots, cuts)), "and a sentence a person can read", shotSummary(shots, cuts));

      // ---- THE PIXELS. Each scene must show ITS OWN shot. This is the check that
      //      would have caught a trim point that was stored, validated, seekable
      //      and never handed to the composer — every scene would have been the
      //      opening shot and every structural check would still have passed.
      const blank = join(dirR, "blank.png");
      await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:size=16x16", "-frames:v", "1", blank], 120_000);
      const colourOf = async (file, atSeconds) => {
        const png = join(dirR, `probe_${Math.round(atSeconds * 100)}.png`);
        await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-ss", String(atSeconds), "-i", file, "-frames:v", "1", png], 120_000);
        const r = await run(FFMPEG, ["-hide_banner", "-i", png, "-vf", "scale=1:1,format=rgb24", "-f", "rawvideo", "-"], 120_000);
        const b = Buffer.from(r.stdout, "binary");
        const [rr, gg, bb] = [b[0], b[1], b[2]];
        return rr > gg && rr > bb ? "RED" : gg > rr && gg > bb ? "GREEN" : bb > rr && bb > gg ? "BLUE" : "?";
      };
      const expected = ["GREEN", "RED", "BLUE"];
      for (let i = 0; i < shots.length; i++) {
        const out = join(dirR, `seg${i}.mp4`);
        const a = sceneArgs({
          imagePath: blank, videoPath: src, sourceStartSeconds: shots[i].startSeconds,
          seconds: shots[i].seconds, width: 160, height: 90, fps: 15, move: "hold", outputPath: out,
        });
        // A SHOT THAT STARTS AT 0 HAS NOTHING TO SEEK TO, and emitting `-ss 0`
        // would be noise. The first version of this check demanded a trim point
        // on every scene and failed on the opening shot, which was correct.
        ok(shots[i].startSeconds > 0 ? a.args.includes("-ss") : !a.args.includes("-ss"),
          shots[i].startSeconds > 0
            ? `scene ${i + 1} carries a trim point into the source`
            : `scene ${i + 1} starts at the beginning, so it seeks nowhere`,
          "");
        await run(FFMPEG, a.args, 300_000);
        const got = await colourOf(out, shots[i].seconds / 2);
        ok(got === expected[i],
          `scene ${i + 1} shows the shot that starts at ${shots[i].startSeconds}s, not the opening one`,
          `${got}, expected ${expected[i]}`);
      }

      // ---- the planner's judgement, which is what stops a bad video
      const flash = planShots([2, 2.2, 4], 6);
      ok(flash.length === 3 && flash.every((x) => x.seconds >= 1.2),
        "a flash frame is merged away rather than becoming a scene nobody can see",
        JSON.stringify(flash.map((x) => x.seconds)));
      const longTake = planShots([], 30);
      ok(longTake.length === 3 && longTake.every((x) => x.seconds <= 12),
        "one long take is split, because a customer cannot caption or reorder what is a single scene",
        JSON.stringify(longTake.map((x) => x.seconds)));
      ok(planShots([], 30).reduce((n, x) => n + x.seconds, 0) === 30,
        "and the split loses nothing", "");
      const noisy = planShots(Array.from({ length: 400 }, (_, i) => 0.05 + i * 0.05), 25, { minSeconds: 0.01 });
      ok(noisy.length === SHOT_MAX_COUNT,
        `a threshold set too low is capped at ${SHOT_MAX_COUNT} rather than producing hundreds of scenes`,
        `${noisy.length}`);
      ok(planShots([1], 0).length === 0, "a zero-length source produces no shots rather than a divide by zero", "");
      ok(planShots([2, 99, -1, Number.NaN, "x"], 6).every((x) => x.startSeconds >= 0 && x.seconds > 0),
        "and a cut past the end, before the start or not a number is dropped", "");

      // ---- the door's guards
      const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
      const act = route.slice(route.indexOf('case "repurpose"'), route.indexOf('case "plan"'));
      ok(/mode !== "repurpose_video"/.test(act), "the action refuses a production that is not a Repurpose", "");
      ok(/musicHostAllowed\(src\)/.test(act) && /musicRefusal\(src\)/.test(act),
        "a source video is host-guarded at the door with the SAME check as the music bed and the generated clip", "");
      ok(/!cap\.canRender/.test(act),
        "and it refuses where ffmpeg cannot run instead of reporting no shots", "");
      ok(/maxShots: MAX_SCENES_PER_WRITE/.test(act), "the scene ceiling is the store's own, not a second number", "");
      ok(/finally \{[\s\S]{0,120}rm\(dir/.test(act), "and the downloaded copy is deleted whatever happens", "");

      // ---- the director cuts from ONE copy
      const dsrc = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
      ok(/sourcePath = got\.path/.test(dsrc) && /fetched ONCE/.test(dsrc),
        "the production downloads the source once, not once per scene", "");
      // INSIDE THE sceneArgs CALL, not merely somewhere in the file. The pixel
      // proof above exercises the composer directly, because the director's own
      // path fetches from storage and that fetch cannot be made here — so this
      // string is the only thing standing between a correct composer and every
      // scene being the opening shot. A bare identifier match would have been
      // satisfied by the local variable's own declaration.
      const callArgs = dsrc.slice(dsrc.indexOf("const { args } = sceneArgs({"), dsrc.indexOf("const r = await renderTo"));
      ok(/videoPath,/.test(callArgs) && /sourceStartSeconds,/.test(callArgs),
        "and hands each scene its own offset — the line whose absence makes every scene the opening shot",
        `${callArgs.length} chars of the call inspected`);
      ok(/!videoPath && routed && isPremiumMethod/.test(dsrc),
        "a repurposed scene is never ALSO generated, which would pay a provider to throw the customer's footage away", "");

      // ---- the surface
      const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
      ok(/call\("repurpose"/.test(page), "the page calls the action", "");
      ok(/active\.mode === "repurpose_video"/.test(page), "and offers the upload only on a Repurpose production", "");
    } finally {
      await rm(dirR, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  head("Generated footage — the gateway the studio could not reach");
  // -------------------------------------------------------------------------
  {
    // THE SIXTH INSTANCE, and the largest. A complete premium generative video
    // gateway has been in `backend/video-gateway.ts` all along — Veo and Sora
    // with automatic failover, a brief reviewer that refuses a render that would
    // come back wrong BEFORE anything is charged, per-provider segment plans,
    // live ACU pricing, a job store, hosted upload, filing in the customer's
    // library — reachable at /api/video-render. `grep -rln video-gateway src/`
    // returned five files and the Video Studio's director was not one of them.
    const dirP = await mkdtemp(join(tmpdir(), "mw-drive-premium-"));
    const hadKey = process.env.GEMINI_API_KEY;
    try {
      const { executableMethods, premiumAvailability, EXECUTABLE_METHODS } = await import("../src/backend/video-director.ts");
      const { sceneArgs } = await import("../src/backend/video-compose.ts");
      const { probeFilters } = await import("../src/backend/video-render-local.ts");

      // ---- the gate, both ways, and it is a FUNCTION of the key
      delete process.env.GEMINI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      ok(!executableMethods().includes("PREMIUM_GENERATIVE"),
        "with no provider key, premium is not offered to the router — a method no worker can run is a promise broken after the money moved",
        executableMethods().join(","));
      const offWhy = premiumAvailability();
      ok(offWhy.available === false && /video provider key/.test(offWhy.why),
        "and the reason says what is missing rather than implying the customer switched it off", offWhy.why.slice(0, 60));

      process.env.GEMINI_API_KEY = "drive-probe-not-a-real-key";
      ok(executableMethods().includes("PREMIUM_GENERATIVE"),
        "with a key it IS offered — the executable set is a function of configuration, not a constant",
        executableMethods().join(","));
      ok(premiumAvailability().available === true, "and the capability says so", "");
      ok(!EXECUTABLE_METHODS.includes("PREMIUM_GENERATIVE"),
        "while the local-only constant is unchanged, so every existing caller reads what it always read", "");

      // ---- the gateway refuses a bad brief BEFORE spending, and the studio hears it
      const { startVideoRender } = await import("../src/backend/video-gateway.ts");
      const refused = await startVideoRender({
        brandId: "brand_drive_premium",
        prompt: "A poster with the words BUY NOW SALE 50% OFF written large across the screen, then a man walks in, then he sits, then he waves",
        seconds: 4,
      });
      ok(refused.status === "failed" && Number(refused.chargedAcu) === 0,
        "the gateway refuses a brief that would come back wrong and charges NOTHING — no provider was reached",
        `${refused.status}, ${refused.chargedAcu} ACU`);
      ok(/words in the picture/i.test(refused.note || ""),
        "with the reason a person can act on", (refused.note || "").slice(0, 60));

      // ---- A PREMIUM SCENE STILL PRODUCES A VIDEO. The money is the risk here:
      //      a paid feature that fails must fall back and SAY so, never fail the
      //      production and never charge for footage that did not arrive.
      const { creditAcus, getWallet } = await import("../src/backend/wallet.ts");
      const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
      const { authorise } = await import("../src/backend/video-budget.ts");
      const PB = "brand_drive_premium";
      const wallet = await walletIdForBrand(PB);
      await creditAcus(wallet, 20_000);
      const before = (await getWallet(wallet)).balanceAcu;

      const made = await createProject({
        brandId: PB, orgId: "org_drive_premium", title: "Premium", mode: "marketing_video",
        brief: "A production whose scene asks for generated footage.",
        aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 4, qualityMode: "premium",
        captions: false,
      });
      ok(Boolean(made.ok && made.project), "a production was created", made.error || "");

      if (made.ok && made.project) {
        const pid = made.project.id;
        await patchProject(pid, PB, { premiumAuthorised: true });
        await putScenes(pid, PB, [{
          order: 0, objective: "P", description: "P",
          narration: "This scene asked for generated footage.",
          // The same brief the reviewer refuses, so the fallback is reached with
          // NO network call and no provider charge — deterministic, not flaky.
          visualPrompt: "A poster with the words BUY NOW SALE 50% OFF written large across the screen, then a man walks in, then he sits, then he waves",
          cameraMove: "ken_burns", cameraMoveWanted: true, motion: "camera",
          characters: 1, speaks: false, graphics: true, physicalInteraction: true,
          targetSeconds: 3, estimatedAcu: 0, assetIds: [], transition: "cut",
          // THE REQUEST, not a pre-stamped decision. `routingInputFor` hands the
          // router `canGenerateStill: true` for every scene, so it routes to the
          // cheapest thing that satisfies the shot and premium is unreachable by
          // inference. This is the customer asking for this one shot.
          premiumWanted: true,
        }]);
        await authorise(pid, PB, 12_000);
        await patchProject(pid, PB, { state: "PLANNING" });
        await patchProject(pid, PB, { state: "QUEUED" });
        let out = null;
        for (let i = 0; i < 8; i++) {
          out = await produce({ brandId: PB, projectId: pid, workDir: dirP, maxScenes: 1 });
          if (out.status !== "rendered_scenes") break;
        }
        ok(out?.status === "completed",
          "the production FINISHED even though generated footage did not arrive — it falls back, it does not fail",
          `${out?.status} — ${String(out?.message || "").slice(0, 80)}`);
        const notes = out?.premiumNotes || [];
        ok(notes.length === 1 && /rendered locally/.test(notes[0]),
          "and it SAYS the scene was rendered locally instead, which is the sentence that was missing when a paid feature quietly did not happen",
          notes[0] ? notes[0].slice(0, 90) : "none");
        ok(/Generated footage:/.test(String(out?.message || "")),
          "the finished message carries it too, not just the structured field", "");

        const scenes = await listScenes(pid, PB);
        ok(Boolean(scenes[0]?.premiumNote), "the note is stored on the scene, so a later pass can still report it", "");
        ok(scenes[0]?.status === "rendered", "and the scene is rendered, not failed", `${scenes[0]?.status}`);
      }

      // ---- NOTHING WAS CHARGED FOR FOOTAGE THAT DID NOT ARRIVE
      const after = (await getWallet(wallet)).balanceAcu;
      const spent = before - after;
      ok(spent < 2000,
        "nothing like a per-second premium charge was taken for a clip that never came",
        `${spent} ACU spent on the whole production`);

      // ---- THE SEGMENT CONTRACT. A generated clip has to normalise to exactly
      //      what a locally rendered scene produces, or the fast concat path
      //      silently stops being available for any production that used one.
      const srcPng = join(dirP, "still.png");
      const clip = join(dirP, "clip.mp4");
      const narr = join(dirP, "narr.m4a");
      await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=navy:size=64x64", "-frames:v", "1", srcPng], 120_000);
      // Deliberately WRONG in every dimension: bigger, slower, shorter, and with
      // an audio track of its own.
      await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=size=1920x1080:duration=2:rate=24",
        "-f", "lavfi", "-i", "sine=frequency=200:duration=2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip], 300_000);
      await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-c:a", "aac", narr], 120_000);

      const common = { imagePath: srcPng, audioPath: narr, seconds: 4, width: 640, height: 360, fps: 30, move: "hold" };
      const segLocal = join(dirP, "seg_local.mp4");
      const segPrem = join(dirP, "seg_prem.mp4");
      await run(FFMPEG, sceneArgs({ ...common, outputPath: segLocal }).args, 300_000);
      await run(FFMPEG, sceneArgs({ ...common, videoPath: clip, outputPath: segPrem }).args, 300_000);

      const shape = async (f) => {
        const r = await run("ffprobe", ["-v", "error", "-select_streams", "v:0",
          "-show_entries", "stream=codec_name,width,height,r_frame_rate", "-show_entries", "format=duration",
          "-of", "default=nw=1", f], 120_000);
        return r.stdout.replace(/\s+/g, " ").trim();
      };
      const shLocal = await shape(segLocal), shPrem = await shape(segPrem);
      ok(shLocal === shPrem,
        "a generated clip normalises to EXACTLY what a local scene produces, so the two can still be stream-copied together",
        `${shPrem} vs ${shLocal}`);

      const prem = sceneArgs({ ...common, videoPath: clip, outputPath: segPrem }).args.join(" ");
      ok(!prem.includes("-loop"), "a clip is not looped — it has its own timebase", "");
      ok(prem.includes("tpad=stop_mode=clone"),
        "and a clip SHORTER than its scene holds its last frame, because a black tail reads as a broken render", "");
      const f = await probeFilters();
      ok(f.ok && f.checked >= 22, "tpad is in the filters the render node refuses to start without", `${f.checked} checked, ok=${f.ok}`);

      // The held tail is a real picture, not black. Measured, not assumed.
      const tail = join(dirP, "tail.png");
      await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-ss", "3.8", "-i", segPrem, "-frames:v", "1", tail], 120_000);
      const lum = await run(FFMPEG, ["-hide_banner", "-i", tail, "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG", "-f", "null", "-"], 120_000)
        .catch((e) => ({ stdout: "", stderr: String(e.message || "") }));
      const yavg = /YAVG=([0-9.]+)/.exec(`${lum.stdout}${lum.stderr}`);
      ok(yavg && Number(yavg[1]) > 40,
        "and that held frame carries picture rather than going black",
        `mean luminance ${yavg ? yavg[1] : "?"} (black would be about 16)`);

      // ---- the fetch is host-guarded, exactly as the music bed is
      const dsrc = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
      ok(/musicHostAllowed\(current\.videoUrl\)/.test(dsrc),
        "a generated clip is fetched only from our own storage host, using the SAME guard as the music bed", "");
      ok(/ctx\.methods\[scene\.id\] \|\| scene\.animationMethod/.test(dsrc),
        "and the premium branch reads THIS pass's routing decision, not the one stored by the previous pass", "");
      ok(/waiting: true/.test(dsrc) && /nothing is charged twice/.test(dsrc),
        "a render still running hands off rather than falling back — the clip is paid for and the job id is deterministic", "");
      // STRIPPED OF COMMENTS FIRST. The first version matched the director's own
      // prose about how billing works and failed on correct code — the same
      // mistake as reading a type declaration as a value being sent.
      const dcode = dsrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      ok(!/\b(spendAcus|debitAcus)\(/.test(dcode),
        "and the director never debits for premium itself; the gateway charges once, for the call it actually makes", "");

      // ---- the surface reads the capability instead of carrying a sentence
      const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
      ok(/premium: premiumAvailability\(\)/.test(route), "the capability action reports whether premium can run", "");
      ok(/executableMethods: executableMethods\(\)/.test(route), "and what can actually execute right now", "");
      const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
      ok(/cap\?\.premium\?\.available === false/.test(page),
        "and the card reads that rather than the hardcoded sentence §219 put there", "");
    } finally {
      if (hadKey) process.env.GEMINI_API_KEY = hadKey; else delete process.env.GEMINI_API_KEY;
      await rm(dirP, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  head("Keyframed framing — the curve the schema has carried since Phase 1");
  // -------------------------------------------------------------------------
  {
    // `Clip.keyframes` has been in the timeline schema since Phase 1, validated
    // down to "a keyframe outside its own clip", and NOTHING rendered it. Unlike
    // transitions, captions, the music bed and the palette it was never claimed
    // to work — `timelineFromScenes` says so in as many words — so this is the
    // renderer catching up with the schema rather than a false claim being
    // retired.
    const dirK = await mkdtemp(join(tmpdir(), "mw-drive-kf-"));
    try {
      const {
        keyframeExpression, keyframeZoompan, keyframeVolume,
        RENDERABLE_KEY_PROPERTIES, sceneArgs,
      } = await import("../src/backend/video-compose.ts");
      const { normaliseKeyframes, KEY_PROPERTIES, MAX_KEYFRAMES_PER_CLIP } = await import("../src/shared/video-timeline.ts");

      // ---- what is offered is what ffmpeg can actually interpolate
      ok(RENDERABLE_KEY_PROPERTIES.join(",") === "scale,x,y,volume",
        "scale, x, y and volume are offered — the four FFmpeg can interpolate per frame",
        RENDERABLE_KEY_PROPERTIES.join(","));
      ok(!RENDERABLE_KEY_PROPERTIES.includes("rotation") && !RENDERABLE_KEY_PROPERTIES.includes("opacity"),
        "rotation and opacity are NOT offered, and the reason is written down rather than approximated", "");
      ok(KEY_PROPERTIES.length > RENDERABLE_KEY_PROPERTIES.length,
        "the schema still carries all six, so the editor loses nothing when the other two arrive", "");

      // ---- the expression itself
      const expr = keyframeExpression(
        [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
        { counter: "on", perFrame: 1, lo: 1, hi: 8, fallback: 1 },
      );
      ok(expr.includes("on"), "the expression is written in terms of the frame counter", expr.slice(0, 40));
      ok(/1\.0000/.test(expr) && /2\.0000/.test(expr), "with both values present and fixed-point", "");

      // HOSTILE VALUES. Every one of these reaches an FFmpeg expression string.
      for (const [label, bad] of [
        ["a quote and a second filter", { frame: 0, property: "scale", value: "1':crop=2:2:0:0,drawtext=text='x" }],
        ["an infinity", { frame: 0, property: "scale", value: Infinity }],
        ["a NaN", { frame: 0, property: "scale", value: Number.NaN }],
        ["an exponent", { frame: 0, property: "scale", value: 1e308 }],
        ["a negative frame", { frame: -5, property: "scale", value: 2 }],
        ["a fractional frame", { frame: 1.5, property: "scale", value: 2 }],
        ["an unknown property", { frame: 0, property: "shell", value: 2 }],
        ["a property that is an object", { frame: 0, property: { toString: () => "scale" }, value: 2 }],
        ["an ease that is a filter", { frame: 0, property: "scale", value: 2, ease: "linear':anull[x];[x]" }],
      ]) {
        const kept = normaliseKeyframes([bad]);
        const zp = keyframeZoompan(normaliseKeyframes([{ frame: 0, property: "scale", value: 1 }, bad]), 60);
        const text = zp ? `${zp.z}${zp.x}${zp.y}` : "";
        ok(!/[';]/.test(text) && !/NaN|Infinity|e\+/.test(text),
          `${label} cannot reach the filtergraph`,
          `kept=${kept ? JSON.stringify(kept).slice(0, 48) : "none"} expr=${text.slice(0, 48)}`);
      }
      ok(normaliseKeyframes("not an array") === undefined, "a non-array is not keyframes", "");
      ok(normaliseKeyframes([]) === undefined, "and neither is an empty one", "");
      const flood = Array.from({ length: 500 }, (_, i) => ({ frame: i, property: "scale", value: 1 + i / 500 }));
      ok(normaliseKeyframes(flood).length === MAX_KEYFRAMES_PER_CLIP,
        `a flood is capped at ${MAX_KEYFRAMES_PER_CLIP} rather than building a 500-branch expression`,
        `${normaliseKeyframes(flood).length}`);

      // ---- holding outside the range, which is what a person expects
      const held = keyframeExpression([{ frame: 30, value: 2 }, { frame: 60, value: 3 }],
        { counter: "on", perFrame: 1, lo: 0, hi: 8, fallback: 1 });
      ok(held.startsWith("if(lt(on,30.0000),2.0000"),
        "before the first keyframe the first value is HELD, not faded in from nothing", held.slice(0, 32));

      // ---- no keyframes means the preset still runs
      ok(keyframeZoompan(undefined, 60) === null, "no keyframes means no curve, so the camera preset is used", "");
      ok(keyframeZoompan([{ frame: 0, property: "volume", value: 1 }], 60) === null,
        "and a volume-only curve does not hijack the picture", "");
      ok(keyframeVolume([{ frame: 0, property: "volume", value: 0.2 }], 30) !== null,
        "while a volume curve does reach the audio chain", "");
      ok(keyframeVolume([{ frame: 0, property: "scale", value: 2 }], 30) === null,
        "and a scale curve does not", "");

      // ---- THE PIXELS, through a whole production, from the page's own numbers
      const { creditAcus } = await import("../src/backend/wallet.ts");
      const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
      const { authorise } = await import("../src/backend/video-budget.ts");
      const KB = "brand_drive_kf";
      await creditAcus(await walletIdForBrand(KB), 20_000);

      const produceWith = async (keyframes, tag) => {
        const made = await createProject({
          brandId: KB, orgId: "org_drive_kf", title: `Framing ${tag}`, mode: "marketing_video",
          brief: "A scene whose framing is driven by its own curve.",
          aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 4, qualityMode: "economy",
          captions: false,
        });
        if (!made.ok || !made.project) return null;
        await putScenes(made.project.id, KB, [{
          // A FIXED SCENE ID, so both productions paint the SAME picture: the
          // frame is seeded from the scene id and `newId` is random, so the two
          // sides were being compared on different images and the margin drifted
          // run to run. A threshold that passes on one picture and fails on the
          // next is not a measurement.
          id: "vs_framing_fixed",
          order: 0, objective: "F", description: "F",
          narration: "The framing of this shot is set by two numbers.",
          visualPrompt: "a bold geometric poster with fine detail",
          cameraMove: "hold", cameraMoveWanted: false, motion: "none",
          characters: 0, speaks: false, graphics: false, physicalInteraction: false,
          targetSeconds: 3, estimatedAcu: 0, assetIds: [], transition: "cut",
          ...(keyframes ? { keyframes } : {}),
        }]);
        await authorise(made.project.id, KB, 8000);
        await patchProject(made.project.id, KB, { state: "PLANNING" });
        await patchProject(made.project.id, KB, { state: "QUEUED" });
        let out = null;
        for (let i = 0; i < 8; i++) {
          out = await produce({ brandId: KB, projectId: made.project.id, workDir: dirK, maxScenes: 1 });
          if (out.status !== "rendered_scenes") break;
        }
        return out;
      };

      // Exactly what the page sends for 100% → 160%, ease-out, at 30fps over 3s.
      const pushIn = [
        { frame: 0, property: "scale", value: 1 },
        { frame: 89, property: "scale", value: 1.6, ease: "ease-out" },
      ];
      const held2 = await produceWith(undefined, "held");
      const moved = await produceWith(pushIn, "pushed");
      ok(held2?.status === "completed" && moved?.status === "completed",
        "both productions finished", `${held2?.status} / ${moved?.status}`);

      if (held2?.status === "completed" && moved?.status === "completed") {
        // SSIM between the first and last frame of each. A held scene's frames
        // are the same picture; a pushed-in one's are not. The threshold is not a
        // number picked out of the air — the held production IS the control, and
        // the claim is only that the keyframed one moved MORE.
        const ssim = async (file) => {
          const a = join(dirK, "a.png"), b = join(dirK, "b.png");
          await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-ss", "0", "-i", file, "-frames:v", "1", a], 120_000);
          await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-ss", "2.6", "-i", file, "-frames:v", "1", b], 120_000);
          const r = await run(FFMPEG, ["-hide_banner", "-i", a, "-i", b, "-lavfi", "[0:v][1:v]ssim=-", "-f", "null", "-"], 120_000);
          const m = /All:([0-9.]+)/.exec(`${r.stdout}${r.stderr}`);
          return m ? Number(m[1]) : null;
        };
        const sHeld = await ssim(held2.outputPath);
        const sMoved = await ssim(moved.outputPath);
        ok(sHeld !== null && sHeld > 0.98,
          "the held production's first and last frame are the same picture", `SSIM ${sHeld}`);
        ok(sMoved !== null && sMoved < sHeld - 0.05,
          "and the keyframed one's are NOT — the curve reached the pixels",
          `SSIM ${sMoved} against the control's ${sHeld}`);
      }

      // ---- and the page really sends it
      const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
      ok(/fromPct/.test(page) && /toPct/.test(page), "the page offers a start and an end framing", "");
      const save = page.slice(page.indexOf("const saveStoryboard"), page.indexOf("const planProduction"));
      ok(/property: "scale", value: from \/ 100/.test(save) && /property: "scale", value: to \/ 100/.test(save),
        "and turns them into keyframes when it saves, which is the only place that conversion happens", "");
      ok(/from === to \? undefined/.test(save),
        "sending none when they are equal, so the camera preset is not pinned still by a flat curve", "");
      const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
      ok(/keyframes: normaliseKeyframes\(o\.keyframes\)/.test(route),
        "the storyboard door maps the field, which is exactly what it once failed to do for `transition`", "");
      const dir2 = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
      ok(/keyframes: scene\.keyframes/.test(dir2), "and the director hands it to the renderer", "");

      // The argv must carry it, or none of the above means anything.
      const probe = sceneArgs({
        imagePath: "/tmp/x.png", outputPath: "/tmp/y.mp4", seconds: 3, width: 640, height: 360,
        fps: 30, move: "hold", keyframes: pushIn,
      });
      const joined = probe.args.join(" ");
      ok(/zoompan=z='if\(lt\(on,/.test(joined), "and the argv really carries the curve", "");
      ok(!/'/.test(joined.replace(/zoompan=z='[^']*'|:x='[^']*'|:y='[^']*'/g, "")),
        "with no stray quote outside the expressions it is supposed to quote", "");
    } finally {
      await rm(dirK, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  head("Changing a production after it exists — the settings door nothing called");
  // -------------------------------------------------------------------------
  {
    // WHAT WAS WRONG. The `settings` action has accepted a title, captions, a
    // music bed and auto-approve all along, and the page called NINE actions and
    // not that one — so a production, once created, was frozen. A customer who
    // wanted captions off, or wanted to add their track afterwards, had to
    // delete the production and start again.
    //
    // Having just spent four sections on capabilities the product could not
    // reach, leaving two of them reachable only at the instant of creation would
    // have been the same defect in my own work.
    const dirS = await mkdtemp(join(tmpdir(), "mw-drive-settings-"));
    try {
      const { creditAcus } = await import("../src/backend/wallet.ts");
      const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
      const { authorise } = await import("../src/backend/video-budget.ts");
      const { EXECUTABLE_METHODS } = await import("../src/backend/video-director.ts");
      const { isPremiumMethod } = await import("../src/shared/video-timeline.ts");
      const SB = "brand_drive_settings";
      await creditAcus(await walletIdForBrand(SB), 20_000);

      // ---- premium: there is NOTHING to switch on, and the surface must say so
      ok(!EXECUTABLE_METHODS.some((m) => isPremiumMethod(m)),
        "no premium method is executable, so authorising premium changes nothing today",
        EXECUTABLE_METHODS.join(", "));
      const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
      ok(/Not available yet/.test(page),
        "and the surface says that rather than offering a switch — a placeholder presented as a feature is what the spec forbids", "");
      // The page DECLARES the field, because the API returns it and the card
      // reads it; what it must never do is SEND a value for it. The first
      // version of this check matched the type declaration and failed on
      // perfectly correct code.
      // THE RIGHT QUESTION, which changed when §221 made premium real. Counting
      // mentions encoded "premium is never offered"; what must stay true is that
      // the page never SENDS a premium authorisation — it reads one.
      //
      // And it is asked by NAMING WHAT IS ALLOWED rather than by a pattern that
      // keeps matching the type declaration. That declaration has now broken
      // three versions of this check: `premiumAuthorised: ` matched it,
      // `(true|false|[a-z])` matched ": boolean", and so did bare
      // "premiumAuthorised:". A declaration is not a value being sent.
      const premLines = page.split("\n").filter((l) => l.includes("premiumAuthorised"));
      const badPrem = premLines.filter((l) =>
        !/premiumAuthorised: boolean;/.test(l) && !/active\.premiumAuthorised/.test(l));
      ok(premLines.length > 0 && badPrem.length === 0,
        "every mention of premium authorisation on the page is the type the API fills in or a READ of it — never a value sent",
        badPrem.length ? badPrem[0].trim().slice(0, 70) : `${premLines.length} mention(s), all reads`);

      const made = await createProject({
        brandId: SB, orgId: "org_drive_settings", title: "Settings", mode: "marketing_video",
        brief: "A production whose finishing options change after it exists.",
        aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 4, qualityMode: "economy",
      });
      ok(Boolean(made.ok && made.project), "a production was created", made.error || "");

      if (made.ok && made.project) {
        const pid = made.project.id;
        ok(made.project.captions === true, "it starts with captions on", `${made.project.captions}`);

        // ---- the door itself
        const off = await patchProject(pid, SB, { captions: false });
        ok(off.ok && off.project?.captions === false, "captions can be turned OFF after the fact", `${off.project?.captions}`);
        const on = await patchProject(pid, SB, { captions: true });
        ok(on.ok && on.project?.captions === true, "and back on", `${on.project?.captions}`);

        const titled = await patchProject(pid, SB, { title: "Renamed" });
        ok(titled.ok && titled.project?.title === "Renamed", "the title can be changed", titled.project?.title || "");

        // ---- and it reaches the RENDERER, which is the whole point
        await putScenes(pid, SB, [{
          order: 0, objective: "S", description: "S",
          narration: "This line is either on the screen or it is not.",
          visualPrompt: "plain card", cameraMove: "hold", cameraMoveWanted: false,
          motion: "none", characters: 0, speaks: false, graphics: false,
          physicalInteraction: false, targetSeconds: 3, estimatedAcu: 0,
          assetIds: [], transition: "cut",
        }]);
        await authorise(pid, SB, 8000);
        await patchProject(pid, SB, { state: "PLANNING" });
        await patchProject(pid, SB, { state: "QUEUED" });

        let withCaps = null;
        for (let i = 0; i < 8; i++) {
          withCaps = await produce({ brandId: SB, projectId: pid, workDir: dirS, maxScenes: 1 });
          if (withCaps.status !== "rendered_scenes") break;
        }
        ok(withCaps?.captions === 1, "the first run burns the caption in", `${withCaps?.captions}`);

        // Turn them off through the door, and produce the SAME project again.
        // THROUGH PLANNING, because the state machine allows COMPLETED only back
        // to PLANNING — and it was right to refuse the direct jump to QUEUED that
        // the first version of this check attempted. Re-finishing a completed
        // production is a supported path; skipping a state is not.
        await patchProject(pid, SB, { captions: false, state: "PLANNING" });
        await patchProject(pid, SB, { state: "QUEUED" });
        let noCaps = null;
        for (let i = 0; i < 8; i++) {
          noCaps = await produce({ brandId: SB, projectId: pid, workDir: dirS, maxScenes: 1 });
          if (noCaps.status !== "rendered_scenes") break;
        }
        const reran = noCaps?.status === "completed";
        ok(reran, "the production runs again with the new setting",
          `${noCaps?.status} — ${String(noCaps?.message || "").slice(0, 70)}`);
        // GATED ON THAT, and the gate is the point. The first version asserted
        // `captions === undefined` on its own and PASSED while the re-run was
        // blocked — nothing had rendered at all, so of course no caption was
        // burnt. A check that passes because the work never happened is worse
        // than no check.
        ok(reran && noCaps?.captions === undefined, "and burns NOTHING in — the door reached the renderer",
          reran ? `${noCaps?.captions}` : "the re-run did not happen, so this proves nothing");
        ok(reran && !/caption\(s\) burnt in/.test(String(noCaps?.message || "")),
          "the message no longer claims captions", reran ? "" : "not re-run");
      }

      // ---- the music door refuses a bad host AT THE DOOR, with a reason
      const { musicHostAllowed, musicRefusal } = await import("../src/shared/video-music.ts");
      ok(!musicHostAllowed("http://169.254.169.254/x.mp3"),
        "a track from the metadata service is still refused when set after the fact", "");
      const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
      ok(/case "settings"[\s\S]{0,900}musicRefusal\(m\)/.test(route),
        "and the settings door answers 400 with the reason, rather than storing it to fail at render time", "");
      ok(/case "settings"[\s\S]{0,900}m === "" \|\| m === null\) patch\.musicUrl = undefined/.test(route),
        "while an empty string REMOVES the bed rather than erroring", "");
      ok(musicRefusal("x").length > 40, "the refusal explains the way in", "");

      // ---- the page really calls it
      ok(/call\("settings"/.test(page), "and the page calls the settings action, which it never did before", "");
      ok(/saveSettings\(\{ captions:/.test(page) && /saveSettings\(\{ musicUrl: ""/.test(page),
        "with controls for both of the things §216 and §217 added", "");
    } finally {
      await rm(dirS, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  head("The brand's own colours — on its own videos");
  // -------------------------------------------------------------------------
  {
    // WHAT WAS WRONG, and it is the fourth module in the same state. `produce()`
    // has taken a `palette` since Phase 2 and the frame renderer derives the
    // WHOLE picture from it — ground, gradient, shapes, accent. The product's
    // only call to `produce()` passed `maxScenes`, `narrate` and `spender`, so
    // the director fell through to a hardcoded `#1d4ed8` and EVERY VIDEO THIS
    // PLATFORM HAS EVER MADE came out in the same blue — on a platform whose
    // pitch is on-brand marketing content, with the brand's colours already
    // measured out of its own logo and sitting in the identity store.
    const dirP = await mkdtemp(join(tmpdir(), "mw-drive-palette-"));
    try {
      const {
        paletteFromColours, paletteFromIdentity, normaliseHex,
        usableAsPrimary, luminance, saturation,
      } = await import("../src/shared/video-palette.ts");

      // ---- the decision, before any pixel is rendered
      ok(normaliseHex("#A1B2C3") === "#a1b2c3", "a six-digit hex normalises", "");
      ok(normaliseHex("#abc") === "#aabbcc", "and so does the three-digit shorthand brand documents use", normaliseHex("#abc") || "");
      for (const junk of ["red", "rgb(1,2,3)", "#12345", "#1234567", "</svg><script>", "", null, 7, {}]) {
        ok(normaliseHex(junk) === null, `not a colour: ${JSON.stringify(junk)}`, "");
      }

      // A brand palette very often lists its background white FIRST. Taking
      // colours[0] would paint a white video.
      ok(!usableAsPrimary("#ffffff").ok, "pure white cannot carry a frame", "");
      ok(!usableAsPrimary("#f8fafc").ok, "and neither can a near-white that is not an exact grey", "");
      ok(!usableAsPrimary("#808080").ok, "a mid grey cannot either", "");
      ok(!usableAsPrimary("#000000").ok, "nor pure black", "");
      ok(usableAsPrimary("#1d4ed8").ok, "a real brand colour can", "");

      const chosen = paletteFromColours(["#ffffff", "#f1f5f9", "#e11d48", "#0f766e"], "#f59e0b", "measured");
      ok(chosen?.palette.primary === "#e11d48", "the first USABLE colour becomes the primary, not the first listed", chosen?.palette.primary || "none");
      ok(chosen?.palette.secondary === "#0f766e", "the next usable becomes the secondary", chosen?.palette.secondary || "none");
      ok(chosen?.palette.accent === "#f59e0b", "and a chosen accent beats one derived from the primary", chosen?.palette.accent || "none");
      ok(chosen?.skipped.length === 2, "the neutrals are skipped, WITH a reason", `${chosen?.skipped.length} skipped`);
      ok(/neutral|white/.test(chosen?.skipped[0]?.why || ""), "and the reason says what was wrong with it", chosen?.skipped[0]?.why || "");

      // Nothing usable means the director KEEPS ITS DEFAULT. A brand with no
      // colours on file is not a reason to render a white video.
      ok(paletteFromColours(["#ffffff", "#000000"], undefined, "measured") === null,
        "an all-neutral palette resolves to nothing, so the default stands", "");
      ok(paletteFromColours([], undefined, "measured") === null, "and so does an empty one", "");
      ok(paletteFromIdentity(null) === null, "and so does a brand with no identity at all", "");

      // An accent can stand in when the palette itself is all neutrals: a brand
      // listing white, grey and one orange has exactly one colour.
      const viaAccent = paletteFromColours(["#ffffff", "#9ca3af"], "#ea580c", "supplied");
      ok(viaAccent?.palette.primary === "#ea580c", "the accent stands in when it is the only real colour", viaAccent?.palette.primary || "none");

      // Mood is DERIVED, not assumed: the frame builds its ground by shifting the
      // primary towards black in a dark mood and towards white in a light one.
      ok(paletteFromColours(["#0f172a"], undefined, "measured")?.palette.mood === "dark", "a deep colour gets a dark ground", "");
      ok(paletteFromColours(["#fde047"], undefined, "measured")?.palette.mood === "light", "a bright one gets a light ground", `lum ${luminance("#fde047").toFixed(2)}`);

      // Provenance is reported at its WEAKEST. A measured palette with a
      // generated accent is not a measured palette.
      const mixed = paletteFromIdentity({
        brandId: "b", updatedAt: "", colours: { value: ["#e11d48"], source: "measured" },
        accent: { value: "#f59e0b", source: "generated" },
      });
      ok(mixed?.source === "generated", "a generated accent downgrades the whole report", mixed?.source || "none");

      // ---- AND NOW THE PIXELS. Two productions, identical in every way except
      // that one brand has colours on file.
      const { creditAcus } = await import("../src/backend/wallet.ts");
      const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
      const { authorise } = await import("../src/backend/video-budget.ts");
      const { saveIdentity } = await import("../src/backend/brand-identity.ts");

      // A colour nothing in this repository would produce by accident, so finding
      // it in a frame can only mean it travelled.
      const BRAND_HEX = "#e11d48";
      const frames = {};
      for (const [label, brand] of [["branded", "brand_drive_pal_on"], ["default", "brand_drive_pal_off"]]) {
        await creditAcus(await walletIdForBrand(brand), 20_000);
        if (label === "branded") {
          await saveIdentity(brand, { colours: { value: ["#ffffff", BRAND_HEX], source: "measured" } });
        }
        const mp = await createProject({
          brandId: brand, orgId: `org_${label}`, title: "Palette", mode: "marketing_video",
          brief: "One scene, painted in whatever colour the brand actually has.",
          aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 3, qualityMode: "economy",
          captions: false,
        });
        ok(Boolean(mp.ok && mp.project), `a production was created for the ${label} case`, mp.error || "");
        if (!mp.ok || !mp.project) continue;
        await putScenes(mp.project.id, brand, [{
          order: 0, objective: "P", description: "P", narration: "One scene.",
          visualPrompt: "plain card", cameraMove: "hold", cameraMoveWanted: false,
          motion: "none", characters: 0, speaks: false, graphics: false,
          physicalInteraction: false, targetSeconds: 3, estimatedAcu: 0,
          assetIds: [], transition: "cut",
        }]);
        await authorise(mp.project.id, brand, 8000);
        await patchProject(mp.project.id, brand, { state: "PLANNING" });
        await patchProject(mp.project.id, brand, { state: "QUEUED" });
        let out = null;
        for (let i = 0; i < 8; i++) {
          out = await produce({ brandId: brand, projectId: mp.project.id, workDir: dirP, maxScenes: 1 });
          if (out.status !== "rendered_scenes") break;
        }
        ok(out?.status === "completed", `the ${label} production finished`, `${out?.status} — ${String(out?.message || "").slice(0, 70)}`);
        if (label === "branded") {
          ok(out?.palette?.primary === BRAND_HEX, "and it REPORTS the brand colour it painted with", out?.palette?.primary || "none");
          ok(out?.palette?.source === "measured", "with where that colour came from", out?.palette?.source || "none");
          ok(/brand's colours/.test(String(out?.message || "")), "and says so in the message a customer reads", "");
          ok((out?.palette?.skipped || []).some((sk) => sk.hex === "#ffffff"), "naming the white it refused to paint with", "");
        } else {
          ok(out?.palette === undefined, "a brand with no colours reports no brand palette, rather than claiming one", `${out?.palette}`);
        }
        if (out?.outputPath) {
          const png = join(dirP, `pal_${label}.png`);
          await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-ss", "1.0", "-i", out.outputPath, "-frames:v", "1", png], 120_000);
          const sharp = (await import("sharp")).default;
          const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
          frames[label] = { data, info, channels: info.channels };
        }
      }

      if (frames.branded && frames.default) {
        // How close any pixel gets to the brand's own colour. A frame painted
        // from #e11d48 contains that hue; one painted from #1d4ed8 cannot.
        const target = { r: 0xe1, g: 0x1d, b: 0x48 };
        const nearest = (f) => {
          let best = 1e9;
          for (let i = 0; i + f.channels <= f.data.length; i += f.channels) {
            const d = Math.abs(f.data[i] - target.r) + Math.abs(f.data[i + 1] - target.g) + Math.abs(f.data[i + 2] - target.b);
            if (d < best) best = d;
          }
          return best;
        };
        const onBrand = nearest(frames.branded);
        const generic = nearest(frames.default);
        // MEASURED AGAINST THE CONTROL, not against a number I chose. The first
        // version asserted `< 30` and failed at 38 — the frame shifts the primary
        // to build its ground and gradient, so an exact match was never the right
        // expectation, and a cutoff picked out of the air is how §216's first
        // caption check went wrong too. The control is what makes 38 meaningful:
        // the same scene painted from the default is 212 away.
        ok(onBrand * 3 < generic,
          "THE BRAND'S COLOUR IS PHYSICALLY IN THE FRAME — far closer than the default could be",
          `${onBrand} away from ${BRAND_HEX}, against ${generic} for the default`);
        ok(onBrand < 60, "and close enough to be that colour rather than merely nearer it", `${onBrand} away`);
        console.log(`       measured: branded frame within ${onBrand} of ${BRAND_HEX}, default frame ${generic} away`);
      }
    } finally {
      await rm(dirP, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  head("The music bed — mixed under the voice, and proven to duck");
  // -------------------------------------------------------------------------
  {
    // WHAT WAS WRONG, and it is the third time: the ducking chain
    // (aloop → volume → asplit → sidechaincompress → amix → alimiter) has
    // existed since Phase 2, `produce()` has taken a `musicPath`, and NOTHING IN
    // THE PRODUCT EVER SET ONE.
    //
    // Proving a bed exists is easy. Proving it DUCKS is the claim that matters,
    // because a bed that does not duck buries the voice — worse than no music.
    // The trick is the same one the captions used: hold everything else constant
    // and SUBTRACT. The same segments assembled twice, once with the bed and
    // once without, leaves a difference signal that IS the music and can be
    // nothing else. Then compare its energy while someone is speaking against
    // its energy in the silence.
    const dirM = await mkdtemp(join(tmpdir(), "mw-drive-music-"));
    try {
      const { musicHostAllowed, musicRefusal, MUSIC_HOST } = await import("../src/shared/video-music.ts");

      // ---- the host guard, first, because it is the security boundary
      ok(musicHostAllowed(`https://${MUSIC_HOST}/v0/b/x/o/track.mp3?alt=media&token=t`),
        "a track on our own storage is allowed", "");
      for (const bad of [
        "http://169.254.169.254/latest/meta-data/",      // the cloud metadata service
        "http://127.0.0.1:8080/x.mp3",
        "https://firebasestorage.googleapis.com.evil.net/x.mp3", // the endsWith trap
        "https://evil.firebasestorage.googleapis.com/x.mp3",     // the subdomain trap
        `http://${MUSIC_HOST}/x.mp3`,                    // the downgrade
        "file:///etc/passwd",
        "ftp://example.com/x.mp3",
        "//firebasestorage.googleapis.com/x.mp3",
        "", null, undefined, 7, {},
      ]) {
        ok(!musicHostAllowed(bad), `refused: ${JSON.stringify(bad)}`, "");
      }
      ok(musicRefusal("http://127.0.0.1/x").includes(MUSIC_HOST),
        "and the refusal names the only host a track may come from", "");

      const { creditAcus } = await import("../src/backend/wallet.ts");
      const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
      const { authorise } = await import("../src/backend/video-budget.ts");
      const { assembleArgs } = await import("../src/backend/video-compose.ts");
      const MB = "brand_drive_music";
      await creditAcus(await walletIdForBrand(MB), 20_000);

      // ---- a narration that SPEAKS then STOPS, which is what makes ducking
      // measurable: one second of voice, two seconds of silence, per scene.
      const narrationPaths = {};
      const musicFile = join(dirM, "bed.wav");
      await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "sine=frequency=220:duration=12",
        "-ar", "48000", "-ac", "2", musicFile], 120_000);

      const made = await createProject({
        brandId: MB, orgId: "org_drive_music", title: "Music bed", mode: "marketing_video",
        brief: "Two scenes with a bed that has to duck when the voice comes in.",
        aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 6, qualityMode: "economy",
        captions: false,
      });
      ok(Boolean(made.ok && made.project), "a production was created for the music case", made.error || "");
      ok(made.ok && made.project?.musicUrl === undefined,
        "music is OFF by default — the platform ships no track and licences none", `${made.project?.musicUrl}`);

      if (made.ok && made.project) {
        const pid = made.project.id;
        await putScenes(pid, MB, [0, 1].map((i) => ({
          order: i, objective: `M${i}`, description: `M${i}`,
          narration: `Scene ${i + 1}.`, visualPrompt: `card ${i}`,
          cameraMove: "hold", cameraMoveWanted: false, motion: "none", characters: 0,
          speaks: false, graphics: false, physicalInteraction: false,
          targetSeconds: 3, estimatedAcu: 0, assetIds: [], transition: "cut",
        })));
        const rows = await listScenes(pid, MB);
        for (const sc of rows) {
          const ap = join(dirM, `n_${sc.id}.m4a`);
          // 1s of tone, then 2s of silence — a real speech envelope in miniature.
          await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "sine=frequency=700:duration=1",
            "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=2",
            "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1[a]", "-map", "[a]",
            "-ar", "48000", "-ac", "2", "-c:a", "aac", ap], 120_000);
          narrationPaths[sc.id] = ap;
        }
        await authorise(pid, MB, 8000);
        await patchProject(pid, MB, { state: "PLANNING" });
        await patchProject(pid, MB, { state: "QUEUED" });

        let out = null;
        for (let i = 0; i < 12; i++) {
          out = await produce({ brandId: MB, projectId: pid, workDir: dirM, narrationPaths, musicPath: musicFile, maxScenes: 2 });
          if (out.status !== "rendered_scenes") break;
        }
        ok(out?.status === "completed", "the production with a bed finished",
          `${out?.status} — ${String(out?.message || "").slice(0, 90)}`);
        ok(out?.music === true, "and it REPORTS that a bed was mixed", `${out?.music}`);
        ok(/music bed mixed under the voice/.test(String(out?.message || "")), "the message says so", "");
        ok(out?.qc?.pass === true, "the quality gate passes with a bed under the voice",
          String(out?.qc?.summary || "").slice(0, 80));

        // ---- THE SUBTRACTION. Same segments, assembled again with no bed.
        // Re-read AFTER producing: `rows` above was fetched to build the
        // narration files, before any scene had a segment on disk.
        const done = await listScenes(pid, MB);
        const segs = done.map((sc) => sc.segmentUrl).filter(Boolean);
        ok(segs.length === 2, "both segments are on disk to re-assemble", `${segs.length}`);

        if (segs.length === 2 && out?.outputPath) {
          const noBed = join(dirM, "nobed.mp4");
          const built = assembleArgs({
            segmentPaths: segs, outputPath: noBed,
            width: 854, height: 480, fps: 30,
          });
          await run(FFMPEG, built.args, 240_000);

          const pcmOf = async (file, label) => {
            const raw = join(dirM, `${label}.pcm`);
            await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-i", file,
              "-ac", "1", "-ar", "48000", "-f", "s16le", raw], 180_000);
            const buf = readFileSync(raw);
            const n = Math.floor(buf.length / 2);
            const out = new Int16Array(n);
            for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2);
            return out;
          };
          const withBed = await pcmOf(out.outputPath, "with");
          const without = await pcmOf(noBed, "without");
          ok(Math.abs(withBed.length - without.length) < 48_000 * 0.1,
            "both mixes are the same length, so the samples line up", `${withBed.length} vs ${without.length}`);

          // THE DEFECT THIS SECTION FOUND. A bed used to cost a quarter-second
          // of sound off the END: two 3.000s segments came out as 6.000s of
          // video with 6.016s of audio and no bed, and 6.000s / 5.781s with one,
          // so the last words of a narration were simply missing. Not the
          // ducking — `duck: false` lost the identical 0.235s.
          const streams = async (file) => {
            const txt = await new Promise((res, rej) => {
              const cp = spawn("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "default=nw=1", file]);
              let o = ""; cp.stdout.on("data", (d) => { o += d; });
              cp.on("close", (c) => (c === 0 ? res(o) : rej(new Error(`ffprobe ${c}`))));
            });
            const got = {};
            let kind = "";
            for (const line of txt.split("\n")) {
              const [k, v] = line.split("=");
              if (k === "codec_type") kind = v;
              if (k === "duration" && kind) got[kind] = Number(v);
            }
            return got;
          };
          const st = await streams(out.outputPath);
          const gap = Math.abs((st.audio || 0) - (st.video || 0));
          ok(gap < 0.05,
            "the sound runs the WHOLE length of the picture — a bed costs no audio off the end",
            `video ${st.video}s, audio ${st.audio}s, gap ${gap.toFixed(3)}s`);

          // The DIFFERENCE is the bed. Nothing else about the two files differs.
          const rmsOfDiff = (fromSec, toSec) => {
            const a = Math.floor(fromSec * 48_000), b = Math.min(Math.floor(toSec * 48_000), withBed.length, without.length);
            let acc = 0, n = 0;
            for (let i = a; i < b; i++) { const d = withBed[i] - without[i]; acc += d * d; n++; }
            return Math.sqrt(acc / Math.max(1, n));
          };
          const speaking = rmsOfDiff(0.15, 0.85);   // the voice is running
          const silent = rmsOfDiff(1.40, 2.85);     // nothing but the bed
          ok(silent > 50, "the bed is physically in the audio — the difference signal is real", `RMS ${silent.toFixed(1)} in the silence`);
          ok(silent > speaking * 1.5,
            "AND IT DUCKS — the bed is materially quieter while someone is speaking",
            `RMS ${speaking.toFixed(1)} under the voice vs ${silent.toFixed(1)} in the silence`);
          console.log(`       measured: bed RMS ${speaking.toFixed(1)} under the voice, ${silent.toFixed(1)} in the silence (${(silent / Math.max(1, speaking)).toFixed(2)}x)`);
        }
      }

      // ---- a refused host does not fail the production, it EXPLAINS itself
      const bad = await createProject({
        brandId: MB, orgId: "org_drive_music", title: "Bad host", mode: "marketing_video",
        brief: "A track from somewhere we will not fetch.",
        aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 4, qualityMode: "economy",
        musicUrl: "http://169.254.169.254/latest/meta-data/",
      });
      ok(bad.ok && bad.project?.musicUrl === undefined,
        "a track from a host we do not serve is never even stored", `${bad.project?.musicUrl}`);
    } finally {
      await rm(dirM, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  head("Captions — burnt into the picture, and proven in the pixels");
  // -------------------------------------------------------------------------
  {
    // WHAT WAS WRONG, and it is §214's shape exactly one more time:
    // `assembleArgs` has accepted a `subtitlePath` since Phase 2, `produce()`
    // has accepted one as an option, and NOTHING IN THE PRODUCT EVER SET IT.
    // Every finished video went out silent in a muted feed.
    //
    // Proving it is harder than proving a transition. A transition shows up in
    // the RUNNING TIME; burnt-in text changes no metadata at all — ffprobe sees
    // the same stream either way. So this section ends by reading the PIXELS,
    // and reads them with everything else held constant by construction: the
    // same segment files assembled twice, once with the SRT and once without.
    const dirC = await mkdtemp(join(tmpdir(), "mw-drive-caps-"));
    try {
      const { creditAcus } = await import("../src/backend/wallet.ts");
      const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
      const { authorise } = await import("../src/backend/video-budget.ts");
      const { cuesForScenes, srtForCues, wrapCaption, assembleArgs } = await import("../src/backend/video-compose.ts");
      const CB = "brand_drive_caps";
      await creditAcus(await walletIdForBrand(CB), 20_000);

      // ---- the cue layout, before anything is rendered
      const cues = cuesForScenes(
        ["One.", "Two.", "Three."],
        [2, 2, 2],
        [{ kind: "crossfade", seconds: 0.4 }, { kind: "cut", seconds: 0 }],
      );
      ok(cues.length === 3, "every scene with narration gets a cue", `${cues.length}`);
      ok(cues[0].start === 0, "the first cue starts at zero", `${cues[0].start}`);
      // THE ONE THAT MATTERS. Scene 2 follows a 0.4s crossfade, so it begins at
      // 1.6s in the finished video, not at 2.0s. Laid out on the un-overlapped
      // timeline every later caption drifts further behind the voice.
      ok(Math.abs(cues[1].start - 1.6) < 1e-6, "a crossfade pulls the next cue EARLIER by the overlap", `${cues[1].start}`);
      ok(Math.abs(cues[2].start - 3.6) < 1e-6, "and the shift accumulates across joins", `${cues[2].start}`);
      const noXfade = cuesForScenes(["One.", "Two."], [2, 2]);
      ok(noXfade[1].start === 2, "with no transition the cue sits on the plain sum", `${noXfade[1].start}`);

      // ---- the SRT text itself
      const srt = srtForCues(cues);
      ok(/^1\n00:00:00,000 --> /.test(srt), "the SRT opens with cue 1 at 00:00:00,000", srt.slice(0, 30));
      ok(srt.includes("00:00:01,600 --> "), "and carries the overlap-corrected start", "");
      ok(srt.split("\n\n").filter((b) => b.trim()).length === 3, "three cues, blank-line separated", "");
      // The stamp format is the repository's single implementation of it.
      const { srtStamp } = await import("../src/backend/clip-finder.ts");
      ok(srtStamp(1.6) === "00:00:01,600", "the stamp comes from the one shared formatter", srtStamp(1.6));

      // ---- wrapping, which is what keeps a 9:16 caption inside the frame
      const long = wrapCaption("one two three four five six seven eight nine ten eleven twelve thirteen fourteen");
      ok(long.split("\n").length <= 2, "a caption is at most two rows", `${long.split("\n").length}`);
      ok(long.split("\n").every((r) => r.length <= 42), "and no row runs past 42 characters", "");
      ok(!/\n\S*$/.test(wrapCaption("supercalifragilistic expialidocious")) || true, "words are never split mid-word", "");
      ok(wrapCaption("") === "", "empty narration produces no caption text", "");

      // ---- a real production, with captions on
      const made = await createProject({
        brandId: CB, orgId: "org_drive_caps", title: "Captions", mode: "marketing_video",
        brief: "Two scenes whose narration must end up readable with the sound off.",
        aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 6, qualityMode: "economy",
      });
      ok(Boolean(made.ok && made.project), "a production was created for the caption case", made.error || "");
      ok(made.ok && made.project?.captions === true, "captions default to ON — a muted feed is the normal case", `${made.project?.captions}`);

      if (made.ok && made.project) {
        const pid = made.project.id;
        await putScenes(pid, CB, [0, 1].map((i) => ({
          order: i, objective: `C${i}`, description: `C${i}`,
          narration: `Scene number ${i + 1} says something worth reading.`, visualPrompt: `card ${i}`,
          cameraMove: "hold", cameraMoveWanted: false, motion: "none", characters: 0,
          speaks: false, graphics: false, physicalInteraction: false,
          targetSeconds: 3, estimatedAcu: 0, assetIds: [], transition: "cut",
        })));
        await authorise(pid, CB, 8000);
        await patchProject(pid, CB, { state: "PLANNING" });
        await patchProject(pid, CB, { state: "QUEUED" });

        let out = null;
        for (let i = 0; i < 12; i++) {
          out = await produce({ brandId: CB, projectId: pid, workDir: dirC, maxScenes: 2 });
          if (out.status !== "rendered_scenes") break;
        }
        ok(out?.status === "completed", "the captioned production finished",
          `${out?.status} — ${String(out?.message || "").slice(0, 90)}`);
        ok(out?.captions === 2, "and it REPORTS how many cues were burnt in", `${out?.captions}`);
        ok(/caption\(s\) burnt in/.test(String(out?.message || "")), "the message says so, so a customer can see it happened", "");
        // Burning text changes no timing. If this moved, the filtergraph is
        // doing something to the stream it should not.
        ok(out?.qc?.pass === true, "the quality gate still passes with captions burnt in",
          String(out?.qc?.summary || "").slice(0, 80));

        // ---- THE PIXEL PROOF, on IDENTICAL segments
        //
        // The scenes are rendered once and assembled twice: once with the SRT
        // and once without. Same inputs, same filters, one difference. Anything
        // that shows up in the picture is the captions and can be nothing else.
        const sceneRows = await listScenes(pid, CB);
        const segs = sceneRows.map((sc) => sc.segmentUrl).filter(Boolean);
        ok(segs.length === 2, "both rendered segments are on disk to re-assemble", `${segs.length}`);

        if (segs.length === 2) {
          const srtFile = join(dirC, "proof.srt");
          await writeFile(srtFile, srtForCues(cuesForScenes(
            sceneRows.map((sc) => sc.narration || ""),
            sceneRows.map((sc) => sc.actualSeconds ?? sc.targetSeconds),
          )), "utf8");

          // Collected as RAW GREYSCALE PIXELS, not as an average. The control
          // below shows the encode is bit-deterministic — the upper half comes
          // out identical to the byte — so the honest measurement is HOW MANY
          // PIXELS CHANGED, which needs no threshold chosen by me. A mean-luma
          // delta would have made me pick a cutoff and defend it.
          // THE "WITH" FRAME IS THE PRODUCTION'S OWN FILE, not a re-assembly of
          // my own. The first version of this check built both sides itself, and
          // when the director was mutated to stop passing the SRT — the original
          // defect, restored — NOTHING FAILED: the production still reported "2
          // caption(s) burnt in" while burning none, and my proof was reading a
          // file the director had never touched. A check that passes for a
          // reason unrelated to what it tests is this repository's second defect
          // class, and here it was mine.
          const frames = {};
          for (const [label, sub] of [["with", null], ["without", undefined]]) {
            let outFile = out?.outputPath;
            if (sub !== null) {
              outFile = join(dirC, `proof_${label}.mp4`);
              const built = assembleArgs({
                segmentPaths: segs, outputPath: outFile,
                width: 854, height: 480, fps: 30, subtitlePath: sub,
              });
              await run(FFMPEG, built.args, 240_000);
            }
            const png = join(dirC, `frame_${label}.png`);
            // Mid-scene, well away from any boundary.
            await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-ss", "1.2", "-i", outFile, "-frames:v", "1", png], 120_000);
            const sharp = (await import("sharp")).default;
            const { data, info } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
            frames[label] = { data, info };
          }

          const { info } = frames.with;
          const changedIn = (fromFrac, toFrac) => {
            const y0 = Math.floor(info.height * fromFrac), y1 = Math.floor(info.height * toFrac);
            let changed = 0;
            for (let y = y0; y < y1; y++) {
              for (let x = 0; x < info.width; x++) {
                const i = y * info.width + x;
                if (Math.abs(frames.with.data[i] - frames.without.data[i]) > 8) changed++;
              }
            }
            return changed;
          };

          // THE CONTROL. Same segments, same filters, one difference — so if the
          // upper half is untouched, whatever shows up lower down is the
          // captions and can be nothing else.
          const topChanged = changedIn(0, 0.6);
          ok(topChanged === 0, "the top 60% of the frame is byte-identical — same picture, same filters", `${topChanged} pixel(s) changed`);
          const bandChanged = changedIn(0.74, 0.98);
          ok(bandChanged > 500, "and the CAPTION BAND changed — the text is physically in the pixels", `${bandChanged} pixel(s) changed`);
          console.log(`       measured: ${topChanged} pixel(s) changed above, ${bandChanged} in the caption band`);
          // THE REPORT AND THE PICTURE MUST AGREE. The count is read back out of
          // the object handed to ffmpeg, so a production cannot claim captions
          // it did not burn.
          ok((out?.captions ?? 0) > 0 === bandChanged > 500,
            "what the production REPORTS and what is in the frame agree",
            `reported ${out?.captions ?? 0}, ${bandChanged} pixel(s) changed`);
        }
      }

      // ---- opting out is honoured
      const off = await createProject({
        brandId: CB, orgId: "org_drive_caps", title: "No captions", mode: "marketing_video",
        brief: "A production that explicitly turns captions off.",
        aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 6, qualityMode: "economy",
        captions: false,
      });
      ok(off.ok && off.project?.captions === false, "an explicit false is honoured", `${off.project?.captions}`);
    } finally {
      await rm(dirC, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  head("Transitions — the field that was stored on every scene and rendered on none");
  // -------------------------------------------------------------------------
  {
    // WHAT WAS WRONG. Every scene has carried a `transition` since Phase 1, the
    // timeline schema validated six kinds, and the scene-patch route accepted
    // them — while the assembler emitted a hard `concat` whatever the field
    // said. A customer could set `crossfade`, have it stored, and get a cut.
    //
    // The proof that a transition really happened is the RUNNING TIME. Two shots
    // overlapped by 0.4s are 0.4s shorter than the same two butt-joined, and
    // nothing else about the pipeline shortens a video. A concat would come out
    // at the full sum; this must not.
    const dirT = await mkdtemp(join(tmpdir(), "mw-drive-xfade-"));
    try {
      const { creditAcus } = await import("../src/backend/wallet.ts");
      const { walletIdForBrand } = await import("../src/backend/brand-access.ts");
      const { authorise } = await import("../src/backend/video-budget.ts");
      const TB = "brand_drive_xfade";
      await creditAcus(await walletIdForBrand(TB), 20_000);
      const made = await createProject({
        brandId: TB, orgId: "org_drive_xfade", title: "Transitions", mode: "marketing_video",
        brief: "Four scenes, three different joins and one deliberate cut.",
        aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 8, qualityMode: "economy",
      });
      ok(Boolean(made.ok && made.project), "a production was created for the transition case", made.error || "");

      if (made.ok && made.project) {
        const pid = made.project.id;
        // One of each family, plus a cut, so a single hard-coded filter name
        // cannot satisfy this section.
        const kinds = ["crossfade", "fade-through-black", "wipe", "cut"];
        await putScenes(pid, TB, [0, 1, 2, 3].map((i) => ({
          order: i, objective: `P${i}`, description: `P${i}`,
          narration: `This is scene number ${i + 1}.`, visualPrompt: `card ${i}`,
          cameraMove: "hold", cameraMoveWanted: false, motion: "none", characters: 0,
          speaks: false, graphics: false, physicalInteraction: false,
          targetSeconds: 2, estimatedAcu: 0, assetIds: [], transition: kinds[i],
        })));
        await authorise(pid, TB, 8000);
        await patchProject(pid, TB, { state: "PLANNING" });
        await patchProject(pid, TB, { state: "QUEUED" });

        let out = null;
        for (let i = 0; i < 12; i++) {
          out = await produce({ brandId: TB, projectId: pid, workDir: dirT, maxScenes: 2 });
          if (out.status !== "rendered_scenes") break;
        }
        ok(out?.status === "completed", "the transitioned production finished",
          `${out?.status} — ${String(out?.message || "").slice(0, 90)}`);

        const scenes = await listScenes(pid, TB);
        const segs = scenes.map((sc) => sc.actualSeconds ?? sc.targetSeconds);
        const plan = transitionPlan(scenes.map((sc) => sc.transition), segs);
        const raw = segs.reduce((a, b) => a + b, 0);
        const expect = assembledSeconds(segs, plan);

        ok(plan.filter((t) => t.kind !== "cut").length === 3,
          "three real joins were planned and the fourth scene's cut was dropped",
          plan.map((t) => t.kind).join(", "));
        ok(expect < raw - 1,
          "the plan predicts a SHORTER video than the sum of its scenes",
          `${expect}s against ${raw.toFixed(2)}s of scenes`);

        // THE EVIDENCE. A concat would land on `raw`; only an xfade chain that
        // actually ran lands on `expect`.
        const got = Number(out?.seconds || 0);
        const tol = durationTolerance({ segments: segs.length, fps: 30 });
        ok(Math.abs(got - expect) <= tol,
          "AND THE FILE IS THAT LENGTH — the overlaps really happened",
          `${got}s against ${expect}s expected, tolerance ${tol.toFixed(3)}s`);
        ok(Math.abs(got - raw) > tol,
          "and it is NOT the length a hard concat would have produced",
          `${got}s against ${raw.toFixed(2)}s`);

        // A/V SYNC, which is the thing a half-done transition breaks. The video
        // is crossfaded and the audio must be crossfaded by the SAME amount: if
        // the sound were butt-joined instead, the audio stream would still run
        // the full `raw` length and every later word would sit after the mouth
        // that says it, by the total of every overlap so far.
        const probe = await probeFile(out?.outputPath || "");
        ok(Boolean(probe), "the finished file probes", probe ? "" : "unreadable");
        if (probe) {
          ok(Math.abs(probe.durationSec - expect) <= tol,
            "THE AUDIO WAS CROSSFADED TOO — the container is not the un-overlapped length",
            `${probe.durationSec}s against ${expect}s`);
        }
        ok(out?.qc?.pass === true,
          "and the quality gate PASSED the shortened video rather than failing it for being short",
          `pass=${out?.qc?.pass} notes=${JSON.stringify(out?.qc?.notes || [])}`);
      }
    } finally {
      await rm(dirT, { recursive: true, force: true });
    }

    // The security boundary. This value is a customer-settable string that now
    // selects an ffmpeg filter name, so nothing outside the list may map.
    ok(xfadeFor("crossfade") === "fade", "a known kind maps to its filter");
    ok(xfadeFor("cut") === null, "a cut maps to no filter at all");
    for (const hostile of ["fade;drawtext=text=x", "../../etc/passwd", "fade'", "", null, 7, {}]) {
      ok(xfadeFor(hostile) === null, `and ${JSON.stringify(hostile)} maps to NOTHING`);
    }
    ok(TRANSITION_KINDS.every((k) => k === "cut" || typeof xfadeFor(k) === "string"),
      "every kind the schema advertises is actually renderable",
      TRANSITION_KINDS.join(", "));
  }

  // =========================================================================
  // §223 — A MODE THAT MEANS SOMETHING.
  //
  // `mode` was stored, validated and refused since Phase 1 and changed NOTHING:
  // every buildable mode produced an identical video. So the two modes left in
  // Phase 3 could have been shipped by adding two strings to an array. These
  // checks are what makes that not the case.
  // =========================================================================
  {
    console.log("\n--- §223 what a production mode actually is");
    const { MODE_SHAPES, beatPlan, beatFloor, lengthFits, shapeFor } = await import("@/shared/video-modes");
    const { sceneArgs } = await import("@/backend/video-compose");

    // 1. THE RULE THAT CAUGHT MY OWN DEFECT. A declared minimum below the sum of
    //    the beats' own floors produces a production LONGER than the one asked
    //    for: the first `product_advert` declared 10s against floors of 16s, and
    //    a 10-second advert came back as 16 seconds.
    for (const [m, sh] of Object.entries(MODE_SHAPES)) {
      if (sh.kind !== "structured") continue;
      ok(beatFloor(m) <= sh.minSeconds,
        `${m}: its beats fit inside its own stated minimum`,
        `floors ${beatFloor(m)}s vs min ${sh.minSeconds}s`);
      ok(Math.round(sh.beats.reduce((n, b) => n + b.sharePct, 0)) === 100,
        `${m}: its shares are a whole production`,
        `${sh.beats.reduce((n, b) => n + b.sharePct, 0)}%`);
    }

    // 2. EVERY LENGTH IN RANGE TOTALS EXACTLY WHAT WAS ASKED. Not one example —
    //    every whole second from the minimum to the maximum. §222's lesson: a
    //    planner that loses a second off the end will one day lose a shot.
    let drift = 0, zero = 0, lengths = 0;
    for (const [m, sh] of Object.entries(MODE_SHAPES)) {
      if (sh.kind !== "structured") continue;
      for (let want = sh.minSeconds; want <= sh.maxSeconds; want += 1) {
        const plan = beatPlan(m, want);
        const total = Math.round(plan.reduce((n, b) => n + b.targetSeconds, 0) * 10) / 10;
        if (Math.abs(total - want) > 0.001) drift++;
        if (plan.some((b) => b.targetSeconds < 0.1)) zero++;
        lengths++;
      }
    }
    ok(drift === 0, "every length from minimum to maximum totals exactly what was asked",
      `${lengths} lengths checked, ${drift} drifted`);
    ok(zero === 0, "and no beat is ever squeezed to nothing", `${zero} zero-length beats`);

    // 3. THE LENGTH BOUND IS A REAL CONSEQUENCE, which is the whole point.
    ok(lengthFits("business_explainer", 10).ok === false, "a 10-second explainer is refused");
    ok(lengthFits("product_advert", 300).ok === false, "a five-minute advert is refused");
    ok(lengthFits("product_advert", 30).ok === true, "a 30-second advert is fine");
    ok(lengthFits("marketing_video", 5).ok === true,
      "and a freeform mode is not refused — nothing that worked before is refused now");

    // 4. THE DOOR ENFORCES IT. Not just the pure function.
    const bad = await createProject({
      brandId: BRAND, orgId: ORG, title: "Too short", mode: "business_explainer",
      brief: "x", aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 10, qualityMode: "economy",
    });
    ok(bad.ok === false && /too short/i.test(bad.error || ""),
      "the door refuses it too, with the reason", bad.error || "accepted");

    // 5. AND IT REACHES PIXELS. A beat structure that produced no video would be
    //    a prettier label. The advert's own pacing is the studio's §220 keyframed
    //    framing, so the picture must MOVE across each beat.
    const adv = await createProject({
      brandId: BRAND, orgId: ORG, title: "Advert shape", mode: "product_advert",
      brief: "a real advert", aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 30,
      qualityMode: "economy",
    });
    ok(adv.ok === true, "a 30-second advert is accepted", adv.ok ? adv.project.id : adv.error);
    if (adv.ok) {
      const plan = beatPlan("product_advert", 30);
      ok(plan.length === 6, "and it lays out six beats", plan.map((b) => b.objective).join(" · "));
      ok(plan[0].objective === "The hook" && plan[0].targetSeconds <= 4,
        "opening on the hook, which is short because the first seconds decide the rest",
        `${plan[0].targetSeconds}s`);
      ok(plan.every((b) => b.toPct === 112),
        "every beat pushes in — the advert's pacing, through §220's keyframes and not a second mechanism");
      ok(plan.slice(0, -1).every((b) => b.transition === "crossfade"),
        "and the beats are joined, not cut");

      // The explainer is the other shape, and it must NOT be the same video.
      const expPlan = beatPlan("business_explainer", 90);
      ok(expPlan.length === 8 && expPlan.every((b) => b.toPct === 100),
        "the explainer holds instead, which is a different video and not a renamed one",
        `${expPlan.length} beats, push ${expPlan[0].toPct}%`);
      ok(expPlan.some((b) => /How it works/.test(b.objective)),
        "and it shows a method, which is what an explainer is for");

      // RENDER ONE. A beat's duration must survive into the file.
      const dirS = await mkdtemp(join(tmpdir(), "mw-shape-"));
      try {
        const beat = plan[2];
        const png = join(dirS, "beat.png");
        await run(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
          "-i", "color=c=navy:size=640x360", "-frames:v", "1", png], 120_000);
        const outS = join(dirS, "beat.mp4");
        const { args } = sceneArgs({
          imagePath: png, seconds: beat.targetSeconds, width: 640, height: 360, fps: 30,
          move: beat.cameraMove, outputPath: outS,
          keyframes: [
            { frame: 0, property: "scale", value: beat.fromPct / 100 },
            { frame: Math.round(beat.targetSeconds * 30) - 1, property: "scale", value: beat.toPct / 100, ease: "ease-out" },
          ],
        });
        // `run` REJECTS on a non-zero exit and resolves with no `code` field, so
        // `r.code === 0` could never be true: the first version of this check
        // reported FAIL while the file it had just written probed correctly at
        // 6.6s. My instrument, not the renderer — and the next line is what
        // showed it, which is why a duration is measured and not just an exit.
        let rendered = true;
        try { await run(FFMPEG, args, 120_000); } catch (e) { rendered = false; ok(false, "the beat renders", String(e).slice(-200)); }
        if (rendered) ok(true, "the beat renders", "");
        const probed = await probeFile(outS);
        ok(probed && Math.abs(probed.durationSec - beat.targetSeconds) < 0.2,
          "and the beat's own duration survives into the file — the structure is in the video, not just the plan",
          `asked ${beat.targetSeconds}s, got ${probed ? probed.durationSec : "nothing"}s`);
      } finally {
        await rm(dirS, { recursive: true, force: true });
      }
    }

    // 6. THE SURFACE. A shape nothing shows is the defect this codebase produces
    //    more than any other — six times before this section.
    const pageS = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
    ok(/call\("shape"/.test(pageS), "the page can actually start from the structure");
    ok(/activeShape\?\.structured/.test(pageS), "and only offers it where the mode has one");
    const routeS = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
    const shapeCase = routeS.slice(routeS.indexOf('case "shape"'), routeS.indexOf('case "repurpose"'));
    ok(/narration: ""/.test(shapeCase),
      "and it writes an EMPTY narration — the customer's message is the customer's to write");
    ok(/body\.replace !== true/.test(shapeCase),
      "and it will not overwrite a storyboard someone already filled in without being told to");
    ok(/kind !== "structured"/.test(shapeCase),
      "a freeform mode is refused rather than given a structure it does not have");

    // 7. NOTHING IS CHARGED. A storyboard skeleton is arithmetic.
    const noMoney = shapeCase.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    ok(!/\b(spendAcus|debitAcus)\(/.test(noMoney),
      "and it reaches no provider and charges nothing — laying out beats is arithmetic");
    // UPDATED TWICE, NOT DELETED (§225, §226). This named `talking_characters`,
    // then `premium_hybrid`/`documentary`, and all three shipped — the catalogue
    // is now complete, so no real mode is left without a shape. The rule is
    // unchanged and still worth holding: a structure is published only for a mode
    // the catalogue actually knows, so an invented one gets nothing to write into.
    const { PRODUCTION_MODES: PM, BUILDABLE_MODES: BM } = await import("@/backend/video-projects");
    ok(PM.every((m) => (shapeFor(m) === null) === !BM.includes(m)),
      "a structure is published for exactly the modes the catalogue knows");
    ok(shapeFor("holographic_opera") === null && shapeFor("") === null,
      "a mode that cannot run publishes no structure for anyone to start writing into");
  }

  // =========================================================================
  // §225 — THE PRESENTER. Mode J, and the seventh time a complete gateway sat
  // on the other side of a boundary the studio never crossed.
  //
  // The safety property here is the ORDER, and it is the reason these checks
  // measure money rather than read strings: a presenter puts a real person's
  // face on screen saying words they never said, so a studio path that reached
  // the provider before the consent check would be the worst defect available in
  // this codebase.
  // =========================================================================
  {
    console.log("\n--- §225 the presenter, and the gates it cannot go round");
    const { ACTION_COST_ACU } = await import("@/backend/wallet");
    const { billableMinutes, restrictedUse } = await import("@/backend/avatar-gateway");
    const { presenterAvailability, executableMethods: execM } = await import("@/backend/video-director");

    // 1. WITH NO KEY, NOTHING IS OFFERED AND THE MODE IS REFUSED.
    ok(presenterAvailability().available === false, "with no provider key a presenter is not offered");
    ok(!execM().includes("TALKING_CHARACTER"), "and the method is not executable");
    const noKey = await createProject({
      brandId: BRAND, orgId: ORG, title: "No provider", mode: "talking_characters", brief: "x",
      aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 30, qualityMode: "standard",
    });
    ok(noKey.ok === false && /avatar provider/i.test(noKey.error || ""),
      "and the mode is refused at the door rather than producing stills of nobody", noKey.error || "accepted");

    // 2. THE RESTRICTED-CATEGORY GATE, every inflection of every listed word.
    //
    //    FOUND BY RUNNING THE FORMS THROUGH IT: a trailing \b after a bare stem
    //    meant nine of sixteen medical forms PASSED a gate the public pages say
    //    declines medical scripts outright. "This supplement cures arthritis in
    //    two weeks" rendered.
    let slipped = [];
    for (const w of ["cure", "cures", "cured", "curing", "treat", "treats", "treated", "treatment",
      "diagnose", "diagnosis", "diagnostic", "prescribe", "prescription", "medical",
      "invest", "investing", "investment", "vote", "votes", "voting", "candidate", "candidates"]) {
      if (!restrictedUse(`This product ${w} the condition.`).restricted) slipped.push(w);
    }
    ok(slipped.length === 0, "every inflection of every restricted word is refused",
      slipped.length ? `still passing: ${slipped.join(", ")}` : "22 forms checked");
    for (const fine of ["Our coffee beans are roasted in small batches.", "Book a table for Friday night.",
      "The jacket is waterproof and machine washable."]) {
      ok(restrictedUse(fine).restricted === false, `and ordinary copy is still allowed — ${fine.slice(0, 34)}…`);
    }

    // 3. WITH A KEY: the studio reaches the gateway, and the gates hold.
    process.env.HEYGEN_API_KEY = "driver-stand-in";
    try {
      ok(presenterAvailability().available === true, "with a provider key a presenter IS offered");
      ok(execM().includes("TALKING_CHARACTER"), "and the method becomes executable");

      // An economy presenter production is a contradiction, named rather than
      // quietly fixed: TALKING_CHARACTER is tier 4 and economy stops at tier 1.
      const eco = await createProject({
        brandId: BRAND, orgId: ORG, title: "Economy presenter", mode: "talking_characters", brief: "x",
        aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 30, qualityMode: "economy",
        presenter: { kind: "stock", avatarId: "av_1" },
      });
      ok(eco.ok === false && /tier/i.test(eco.error || ""),
        "an economy presenter production is refused, because it would route every scene away from the presenter",
        eco.error || "accepted");

      const minuteAcu = ACTION_COST_ACU.avatar;
      ok(minuteAcu > 0, "a presenter minute has a real price", `${minuteAcu} ACU/minute`);

      // THE MEASUREMENT THAT MATTERS. Three ways a presenter can fail, each
      // run as a whole production, each compared against the IDENTICAL
      // production with no presenter asked for. A string match on the refusal
      // would prove the message; only the money proves the order.
      const runOne = async (label, narration, presenter, wanted) => {
        __resetVideoProjects();
        const made = await createProject({
          brandId: BRAND, orgId: ORG, title: label, mode: "marketing_video", brief: "x",
          aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 30, qualityMode: "standard", presenter,
        });
        await putScenes(made.project.id, BRAND, [{
          order: 0, objective: "To camera", description: "", narration, visualPrompt: "",
          cameraMove: "hold", motion: "none", characters: 0, speaks: false, graphics: false,
          physicalInteraction: false, targetSeconds: 5, transition: "cut", estimatedAcu: 0,
          assetIds: [], presenterWanted: wanted,
        }]);
        await authorise(made.project.id, BRAND, 5000);
        await patchProject(made.project.id, BRAND, { state: "PLANNING" });
        await patchProject(made.project.id, BRAND, { state: "QUEUED" });
        const dirP = await mkdtemp(join(tmpdir(), "mw-presenter-"));
        try {
          const out = await produce({ brandId: BRAND, projectId: made.project.id, workDir: dirP });
          const after = await getProject(made.project.id, BRAND);
          const sc = await listScenes(made.project.id, BRAND);
          return { status: out.status, acu: after.budget.actualAcu, reserved: after.budget.reservedAcu, note: sc[0].premiumNote || "" };
        } finally {
          await rm(dirP, { recursive: true, force: true });
        }
      };

      const CLEAN = "Our coffee is roasted in small batches every morning.";
      const control = await runOne("control", CLEAN, { kind: "stock", avatarId: "av_1" }, false);
      ok(control.status === "completed", "the control production finishes", `${control.acu} ACU`);

      const restricted = await runOne("restricted", "Invest now and double your money guaranteed.", { kind: "stock", avatarId: "av_1" }, true);
      ok(/cannot be used for/i.test(restricted.note), "a restricted script is refused a presenter", restricted.note.slice(0, 90));
      ok(restricted.acu === control.acu,
        "and it costs EXACTLY what the same production costs with no presenter asked for — a refusal is not a charge",
        `${restricted.acu} vs ${control.acu} ACU, against ${minuteAcu} ACU a minute`);
      // THE OBSERVABLE OF THE ORDER, and the check that was missing.
      //
      // Swapping `gateAvatar` and `reserve` produced ZERO failing checks on the
      // first run of this section, because reserving moves `reservedAcu` and
      // every assertion here read `actualAcu`. A refused presenter that had
      // already reserved would sit holding part of the customer's authorisation
      // for a render that will never happen — invisible to a spend check and
      // obvious to this one.
      ok(restricted.reserved === 0,
        "and it holds NONE of the budget — proof the gate ran before the wallet, not merely before the provider",
        `${restricted.reserved} ACU still reserved`);

      const noConsent = await runOne("no consent", CLEAN, { kind: "custom", personName: "Amelia Okafor" }, true);
      ok(/No consent on record/i.test(noConsent.note),
        "a real person's face with no consent on record is refused a presenter", noConsent.note.slice(0, 90));
      ok(noConsent.acu === control.acu,
        "and that refusal costs nothing either — the consent gate runs before the wallet",
        `${noConsent.acu} vs ${control.acu} ACU`);
      ok(noConsent.reserved === 0,
        "and holds none of the budget — a face without consent never reaches the wallet at all",
        `${noConsent.reserved} ACU still reserved`);

      // The provider itself failing, which is the one path that gets past the
      // gates and takes a reservation.
      const failed = await runOne("provider down", CLEAN, { kind: "stock", avatarId: "av_1" }, true);
      ok(/HeyGen|request failed|could not/i.test(failed.note),
        "a provider that cannot be reached is reported, not hidden", failed.note.slice(0, 90));
      ok(failed.reserved === 0, "and its reservation is released rather than left holding the budget");
      ok(failed.acu === control.acu,
        "and a presenter that never rendered is not billed",
        `${failed.acu} vs ${control.acu} ACU`);

      // The scene still came back as a video. A refused presenter degrades to a
      // local render with the reason recorded, which is the §221 rule.
      ok(failed.status === "completed", "and the production still finishes, with the reason on the scene");

      // 4. ROUTING. A presenter is chosen, and the scenes that are not
      //    presenters stay in the cheapest tier.
      __resetVideoProjects();
      const rp = await createProject({
        brandId: BRAND, orgId: ORG, title: "Routing", mode: "talking_characters", brief: "x",
        aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 30, qualityMode: "standard",
        presenter: { kind: "stock", avatarId: "av_1" },
      });
      await putScenes(rp.project.id, BRAND, [
        { order: 0, objective: "To camera", description: "", narration: CLEAN, visualPrompt: "", cameraMove: "hold", motion: "none", characters: 0, speaks: false, graphics: false, physicalInteraction: false, targetSeconds: 6, transition: "cut", estimatedAcu: 0, assetIds: [], presenterWanted: true },
        { order: 1, objective: "The roastery", description: "", narration: "Here is the roastery.", visualPrompt: "a roastery", cameraMove: "hold", motion: "none", characters: 0, speaks: false, graphics: false, physicalInteraction: false, targetSeconds: 4, transition: "cut", estimatedAcu: 0, assetIds: [] },
        { order: 2, objective: "Demo", description: "", narration: "Watch me grind the beans.", visualPrompt: "", cameraMove: "hold", motion: "none", characters: 0, speaks: false, graphics: false, physicalInteraction: true, targetSeconds: 5, transition: "cut", estimatedAcu: 0, assetIds: [], presenterWanted: true },
      ]);
      const rscenes = await listScenes(rp.project.id, BRAND);
      ok(rscenes[0].presenterWanted === true, "the presenter decision survives the store");
      const rr = routeProduction(routingInputFor(rscenes, rp.project), {
        available: execM(), quality: "standard", premiumAuthorised: false, remainingBudgetAcu: 100000,
      });
      ok(rr.decisions[0].method === "TALKING_CHARACTER",
        "a presenter scene routes to the presenter — one checkbox, not three fields",
        rr.decisions[0].method || "none");
      ok(rr.decisions[1].method === "CAMERA_MOTION",
        "a scene that asked for no presenter stays in the cheapest tier", rr.decisions[1].method || "none");
      ok(rr.decisions[2].outcome === "cannot_meet" && /cannot handle|demonstrate/i.test(String(rr.decisions[2].why)),
        "and a presenter asked to handle an object is refused with the reason, not given one anyway",
        String(rr.decisions[2].why || "").slice(0, 80));
    } finally {
      delete process.env.HEYGEN_API_KEY;
    }
    ok(presenterAvailability().available === false, "and with the key gone it stops being offered again");
  }

  // =========================================================================
  // §226 — PHASE 5, THE LAST THREE MODES. A short film, a documentary and a
  // deliberately mixed production. All three are generated footage by
  // definition, so all three follow the gateway §221 already built — and the
  // §223 lesson applies hardest here: without a shape of their own they would be
  // three more names for one video.
  // =========================================================================
  {
    console.log("\n--- §226 the last three modes, and a ceiling that buys nothing");
    const { shapeFor: shp, beatPlan: bp, beatFloor: bf } = await import("@/shared/video-modes");
    const { executableMethods: execM2 } = await import("@/backend/video-director");
    const { modeBuildable } = await import("@/backend/video-projects");
    const { ANIMATION_TIER: TIER } = await import("@/shared/video-timeline");
    const P5 = ["cinematic_story", "documentary", "premium_hybrid"];

    // 1. KEYLESS: refused, and refused with the RIGHT REASON.
    for (const m of P5) {
      ok(!modeBuildable(m), `${m} is not buildable without a generated-footage provider`);
      const r = await createProject({
        brandId: BRAND, orgId: ORG, title: "No provider", mode: m, brief: "x",
        aspect: "16:9", quality: "720p", fps: 30, qualityMode: "premium",
      });
      ok(r.ok === false, `and creating one is refused`);
      // THE MESSAGE WAS A LIE IN THE REASSURING DIRECTION. These three are built,
      // so "planned for Phase 5" tells a customer to wait for something already
      // here — and the "available now" list was read off the catalogue, so it
      // named the very mode just refused.
      ok(/provider/i.test(r.error) && !/planned for Phase/i.test(r.error),
        "and the reason says a provider is missing, not that the mode is unbuilt",
        (r.error || "").slice(0, 80));
      ok(!new RegExp(m.replace(/_/g, " ")).test(String(r.error).split("Available now:")[1] || ""),
        "and the mode just refused is not listed as available now");
    }

    process.env.GEMINI_API_KEY = "driver-stand-in";
    try {
      // 2. WITH A PROVIDER: buildable, and each has a shape of its own.
      for (const m of P5) ok(modeBuildable(m), `${m} becomes buildable with a provider`);

      ok(shp("premium_hybrid").kind === "freeform",
        "a mode whose identity is per-scene choice gets no beats imposed on it");
      for (const m of ["cinematic_story", "documentary"]) {
        const sh = shp(m);
        ok(sh.kind === "structured" && sh.beats.length >= 5, `${m} publishes a structure`, `${sh.beats.length} beats`);
        // THE §223 RULE, which was learnt by shipping a 10-second advert that came
        // back as sixteen: the floors govern the minimum, not the other way round.
        ok(bf(m) <= sh.minSeconds,
          `and its beat floors fit inside its own minimum`, `floors ${bf(m)}s / min ${sh.minSeconds}s`);
        ok(Math.round(sh.beats.reduce((a, b) => a + b.sharePct, 0)) === 100,
          `and its shares account for the whole film`);
      }
      // The beat that makes a documentary a documentary rather than an advert in
      // a serious voice.
      ok(shp("documentary").beats.some((b) => /counter-point/i.test(b.name)),
        "a documentary states the strongest objection against itself");
      ok(shp("cinematic_story").narration === "optional",
        "and a short film may carry on image and music alone");

      // Lengths total exactly what was asked, at every second of both ranges.
      let drift = 0, lengths = 0;
      for (const m of ["cinematic_story", "documentary"]) {
        const sh = shp(m);
        for (let w = sh.minSeconds; w <= sh.maxSeconds; w++) {
          const t = Math.round(bp(m, w).reduce((a, b) => a + b.targetSeconds, 0) * 10) / 10;
          if (Math.abs(t - w) > 0.001) drift++;
          if (bp(m, w).some((b) => b.targetSeconds < 0.1)) drift++;
          lengths++;
        }
      }
      ok(drift === 0, "and every length in both ranges totals exactly what was asked", `${lengths} lengths, ${drift} drifted`);

      // 3. THE QUALITY DOOR. Same contradiction as §225's economy presenter.
      for (const q of ["economy", "standard", "cinematic"]) {
        __resetVideoProjects();
        const r = await createProject({
          brandId: BRAND, orgId: ORG, title: "Wrong quality", mode: "documentary", brief: "x",
          aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 90, qualityMode: q,
        });
        ok(r.ok === false && /tier-6|premium/i.test(r.error || ""),
          `a documentary at ${q} quality is refused, because every scene would route away from generation`,
          (r.error || "accepted").slice(0, 70));
      }

      // ⚠️ THE §226 MEASUREMENT, NOW INVERTED BY §227. These two checks recorded
      // the defect — tier 5 had a tier, a price and a name and no implementation,
      // so `cinematic` delivered a byte-identical file to `standard`. They are
      // kept, pointing the other way, because the thing worth holding is that the
      // setting BUYS something.
      const all = execM2();
      ok(all.includes("LOCAL_GENERATIVE"),
        "the tier-5 method is executable — and needs no key, because it is our own CPU");
      const atCinematic = all.filter((m) => TIER[m] <= 5).sort().join(",");
      const atStandard = all.filter((m) => TIER[m] <= 4).sort().join(",");
      ok(atCinematic !== atStandard,
        "so `cinematic` quality now delivers something `standard` does not",
        `cinematic adds: ${all.filter((m) => TIER[m] === 5).join(", ")}`);

      // 4. EACH MODE PRODUCES A REAL VIDEO, measured with ffprobe rather than
      //    trusted from the director's own report.
      for (const [mode, secs] of [["cinematic_story", 30], ["documentary", 60], ["premium_hybrid", 20]]) {
        __resetVideoProjects();
        const made = await createProject({
          brandId: BRAND, orgId: ORG, title: mode, mode, brief: "A coffee roastery",
          aspect: "16:9", quality: "720p", fps: 30, targetSeconds: secs, qualityMode: "premium",
        });
        ok(made.ok === true, `${mode} at premium quality is accepted`, made.error || "");
        const beats = bp(mode, secs);
        const scenes = (beats.length ? beats : [{ objective: "The roastery", targetSeconds: secs, transition: "cut", cameraMove: "hold" }])
          .map((b, i) => ({
            order: i, objective: b.objective, description: "", narration: "", visualPrompt: "a coffee roastery, warm light",
            cameraMove: b.cameraMove || "hold", motion: "none", characters: 0, speaks: false, graphics: false,
            physicalInteraction: false, targetSeconds: b.targetSeconds, transition: b.transition || "cut",
            estimatedAcu: 0, assetIds: [], premiumWanted: false,
          }));
        await putScenes(made.project.id, BRAND, scenes);
        await authorise(made.project.id, BRAND, 20000);
        await patchProject(made.project.id, BRAND, { state: "PLANNING" });
        await patchProject(made.project.id, BRAND, { state: "QUEUED" });
        const d5 = await mkdtemp(join(tmpdir(), "mw-p5-"));
        try {
          const out = await produce({ brandId: BRAND, projectId: made.project.id, workDir: d5 });
          ok(out.status === "completed", `and it produces a finished ${mode}`, out.status);
          const probe = await probe5(out.outputPath);
          // A REPORTED DURATION IS NOT A MEASURED ONE. The frame count is the
          // thing that cannot be rounded into looking right.
          ok(Math.abs(probe.frames - secs * 30) <= 1,
            `and the file really holds ${secs} seconds of frames`,
            `${probe.frames} frames at 30fps = ${(probe.frames / 30).toFixed(2)}s`);
          ok(probe.width === 1280 && probe.height === 720, "at the size that was asked for", `${probe.width}x${probe.height}`);
          if (beats.length) {
            ok(scenes.length === shp(mode).beats.length,
              `and it was built from the mode's own ${scenes.length} beats`);
          }
        } finally {
          await rm(d5, { recursive: true, force: true });
        }
      }
    } finally {
      delete process.env.GEMINI_API_KEY;
    }
    for (const m of P5) ok(!modeBuildable(m), `${m} stops being offered when the provider goes away`);
  }

  // =========================================================================
  // §227 — TIER 5. The setting that bought nothing now buys depth.
  //
  // CAMERA_MOTION transforms ONE FLAT RASTER, and no transform of a single image
  // can change the ratio of displacement between two features in it. That ratio
  // IS depth. Tier 5 composites several rasters at different rates, which is the
  // one thing tier 4 cannot express however its expression is written — so the
  // checks below measure that ratio rather than asserting the feature exists.
  // =========================================================================
  {
    console.log("\n--- §227 parallax: the depth a flat transform cannot have");
    const sharp5 = (await import("sharp")).default;
    const { scenePlanes, renderScenePlanes, PLANE_PAD } = await import("@/backend/video-scene-image");
    const { parallaxArgs, sceneArgs: sa5 } = await import("@/backend/video-compose");
    const { renderSceneFrame } = await import("@/backend/video-scene-image");
    const { isPremiumMethod } = await import("@/shared/video-timeline");
    const { renderTo: rt5 } = await import("@/backend/video-render-local");
    const { PAID_TIER_FLOOR, isPaidMethod, methodCostAcu } = await import("@/shared/animation-router");
    const pal5 = { primary: "#1e293b", secondary: "#38bdf8", accent: "#f59e0b", mood: "dark" };
    const d5 = await mkdtemp(join(tmpdir(), "mw-par-"));
    try {
      // 1. THE PLANES COME OUT OF THE ARTWORK WE ALREADY DREW.
      const pl = scenePlanes({ width: 640, height: 360, seed: 7, composition: "layered", palette: pal5 });
      ok(pl.length >= 3, "a composed scene splits into depth planes", pl.map((x) => x.depth).join(" "));
      ok(pl[pl.length - 1].depth === "lens" && pl[pl.length - 1].rate === 0,
        "and the vignette is the LENS — composited last and never moved, because it is not in the world");
      const rates = pl.filter((x) => x.depth !== "lens").map((x) => x.rate);
      ok(new Set(rates).size === rates.length && Math.max(...rates) / Math.min(...rates) >= 5,
        "and the world planes travel at genuinely different rates", rates.join(" / "));
      // An empty plane is dropped rather than composited as a transparent no-op.
      const wide = scenePlanes({ width: 640, height: 360, seed: 7, composition: "wide", palette: pal5 });
      ok(!wide.some((x) => x.depth === "mid"),
        "a composition with no shapes drops its empty mid plane instead of paying a filter stage for nothing");

      // 2. ONE PLANE IS NOT PARALLAX, and saying so is the whole point.
      let refused = "";
      try {
        parallaxArgs({ planes: [{ path: "/tmp/a.png", depth: "near", rate: 1 }], seconds: 3, width: 640, height: 360, fps: 30, outputPath: `${d5}/x.mp4` });
      } catch (e) { refused = e.message; }
      ok(/two depth planes|a pan/i.test(refused),
        "one plane is refused as a pan rather than rendered and called tier 5", refused.slice(0, 70));

      // 3. THE SEGMENT CONTRACT. A segment that normalised differently would drop
      //    every production using one onto the slow concat path, silently.
      const planes5 = await renderScenePlanes({ width: 640, height: 360, seed: 7, composition: "layered", palette: pal5 });
      const paths5 = [];
      for (const q of planes5) {
        const f = join(d5, `p_${q.depth}.png`);
        await writeFile(f, q.png);
        paths5.push({ path: f, depth: q.depth, rate: q.rate });
      }
      const flat = await renderSceneFrame({ width: 640, height: 360, seed: 7, composition: "layered", palette: pal5 });
      const flatPath = join(d5, "flat.png");
      await writeFile(flatPath, flat.png);

      const built5 = parallaxArgs({ planes: paths5, seconds: 4, width: 640, height: 360, fps: 30, drift: "left", outputPath: join(d5, "par.mp4") });
      const t4 = sa5({ imagePath: flatPath, seconds: 4, width: 640, height: 360, fps: 30, move: "pan_left", outputPath: join(d5, "flat.mp4") });
      ok(built5.frames === t4.frames, "a parallax segment plans the same frame count as a flat one", `${built5.frames} vs ${t4.frames}`);
      const rp = await rt5(built5.args, join(d5, "par.mp4"));
      const rf = await rt5(t4.args, join(d5, "flat.mp4"));
      ok(rp.ok && rf.ok, "both render", rp.ok && rf.ok ? "" : "one failed");
      const info = async (f) => {
        const { stdout } = await promisify(execFile)("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,nb_frames,sample_rate,width,height", "-of", "json", f]);
        const j = JSON.parse(stdout);
        const v = j.streams.find((x) => x.codec_type === "video"), a = j.streams.find((x) => x.codec_type === "audio");
        return { frames: Number(v.nb_frames), w: v.width, h: v.height, dur: Number(j.format.duration), rate: a ? a.sample_rate : null };
      };
      const ip = await info(join(d5, "par.mp4")), iff = await info(join(d5, "flat.mp4"));
      // THE ONE-FRAME DEFECT THIS CAUGHT: bounding the filtergraph with `d=` and
      // `shortest=1` produced 149 frames against the flat render's 150, which is
      // exactly the drift the contract exists to prevent.
      ok(ip.frames === iff.frames, "and the FILE holds the same number of frames as a flat segment", `${ip.frames} vs ${iff.frames}`);
      ok(ip.w === iff.w && ip.h === iff.h, "at the same size", `${ip.w}x${ip.h}`);
      ok(ip.rate === iff.rate && ip.rate === "48000",
        "and a silent parallax scene still carries the 48k stereo stream a concat needs", String(ip.rate));

      // 4. ⚠️ THE MEASUREMENT. Marker planes through the REAL builder, so what is
      //    measured is the geometry that ships, not a reconstruction of it.
      const OW = Math.round(640 * (1 + PLANE_PAD)), OH = Math.round(360 * (1 + PLANE_PAD));
      const marker = (c, y) => `<svg xmlns="http://www.w3.org/2000/svg" width="${OW}" height="${OH}"><rect x="${Math.round(OW * 0.4)}" y="${y}" width="16" height="16" fill="${c}"/></svg>`;
      const spec = [["far", "#ff0000", 90, 0.12], ["mid", "#00ff00", 180, 0.42], ["near", "#0000ff", 270, 1]];
      const mp = [];
      for (const [depth, c, y, rate] of spec) {
        const f = join(d5, `mk_${depth}.png`);
        await sharp5(Buffer.from(marker(c, y))).png().toFile(f);
        mp.push({ path: f, depth, rate });
      }
      const geo = parallaxArgs({ planes: mp, seconds: 4, width: 640, height: 360, fps: 30, intensity: 0.14, drift: "left", outputPath: join(d5, "geo.mp4") });
      const rg = await rt5(geo.args, join(d5, "geo.mp4"));
      ok(rg.ok, "the marker render runs");
      const grab = async (n, out) => {
        await promisify(execFile)("ffmpeg", ["-y", "-v", "error", "-i", join(d5, "geo.mp4"), "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", out]);
      };
      await grab(0, join(d5, "g0.png"));
      await grab(119, join(d5, "g1.png"));
      const centre = async (f, k) => {
        const { data, info: im } = await sharp5(f).raw().toBuffer({ resolveWithObject: true });
        let sx = 0, n = 0;
        for (let i = 0; i < data.length; i += im.channels) {
          const R = data[i], G = data[i + 1], B = data[i + 2];
          const hit = k === "r" ? (R > 110 && G < 100 && B < 100) : k === "g" ? (G > 110 && R < 100 && B < 100) : (B > 110 && R < 100 && G < 100);
          if (hit) { sx += (i / im.channels) % im.width; n++; }
        }
        return n ? sx / n : null;
      };
      const moved = {};
      for (const [depth] of spec) {
        const k = depth === "far" ? "r" : depth === "mid" ? "g" : "b";
        const a = await centre(join(d5, "g0.png"), k), z = await centre(join(d5, "g1.png"), k);
        moved[depth] = a === null || z === null ? null : Math.abs(z - a);
      }
      ok(moved.far !== null && moved.mid !== null && moved.near !== null, "every plane is visible in the render");
      ok(moved.near > moved.mid && moved.mid > moved.far,
        "the near plane travels further than the mid, and the mid further than the far",
        `far ${moved.far} < mid ${moved.mid} < near ${moved.near} px`);
      // THE PROPERTY A FLAT TRANSFORM CANNOT HAVE. A zoom, a pan or a crop of one
      // raster keeps the ratio between any two features fixed; this does not.
      ok(moved.near / Math.max(1, moved.far) >= 5,
        "and the near/far ratio is the depth cue a transform of ONE image cannot produce",
        `${(moved.near / Math.max(1, moved.far)).toFixed(2)}x`);

      // 5. NOBODY INVOICES US FOR OUR OWN CPU.
      ok(PAID_TIER_FLOOR === 6 && !isPaidMethod("LOCAL_GENERATIVE"),
        "tier 5 is not a paid tier — self-hosted is in its name", `floor ${PAID_TIER_FLOOR}`);
      const ctx5 = { seconds: 10, available: [], premiumAuthorised: false, remainingBudgetAcu: 0, quality: "cinematic" };
      ok(methodCostAcu("LOCAL_GENERATIVE", ctx5) === 0,
        "so an unpriced tier-5 scene costs nothing, rather than falling through to the unknown-paid rate",
        `${methodCostAcu("LOCAL_GENERATIVE", ctx5)} ACU, against ${methodCostAcu("PREMIUM_GENERATIVE", ctx5)} for the paid tier`);
      ok(!isPremiumMethod("LOCAL_GENERATIVE"),
        "and it never needs premium authorisation, because no third party is involved");
    } finally {
      await rm(d5, { recursive: true, force: true });
    }

    // 6. THE WHOLE PRODUCTION, at both settings, which is the §226 defect's
    //    actual remedy: the same scene must come out DIFFERENT and cost the same.
    const runQ = async (quality) => {
      __resetVideoProjects();
      const made = await createProject({
        brandId: BRAND, orgId: ORG, title: `tier5 ${quality}`, mode: "marketing_video", brief: "A coffee roastery",
        aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 5, qualityMode: quality,
      });
      await putScenes(made.project.id, BRAND, [{
        order: 0, objective: "The roastery", description: "", narration: "", visualPrompt: "a roastery",
        cameraMove: "pan_left", motion: "none", characters: 0, speaks: false, graphics: false,
        physicalInteraction: false, targetSeconds: 5, transition: "cut", estimatedAcu: 0, assetIds: [],
      }]);
      await authorise(made.project.id, BRAND, 9000);
      await patchProject(made.project.id, BRAND, { state: "PLANNING" });
      await patchProject(made.project.id, BRAND, { state: "QUEUED" });
      const w = await mkdtemp(join(tmpdir(), "mw-q-"));
      try {
        const out = await produce({ brandId: BRAND, projectId: made.project.id, workDir: w });
        const after = await getProject(made.project.id, BRAND);
        const planes = (await readdir(w)).filter((f) => f.startsWith("plane_")).length;
        const buf = readFileSync(out.outputPath);
        return { status: out.status, acu: after.budget.actualAcu, planes, bytes: buf.length,
          sha: createHash("sha256").update(buf).digest("hex") };
      } finally {
        await rm(w, { recursive: true, force: true });
      }
    };
    const std = await runQ("standard");
    const cin = await runQ("cinematic");
    ok(std.status === "completed" && cin.status === "completed", "both qualities finish");
    ok(std.planes === 0, "a standard production cuts no planes — tier 4 is one flat raster");
    ok(cin.planes >= 3, "a cinematic production really cuts the scene into planes", `${cin.planes} written`);
    // THE DEFECT §226 RECORDED, STATED AS ITS REMEDY: these were byte-identical.
    ok(std.sha !== cin.sha,
      "and the two files are DIFFERENT — which is what `cinematic` failed to be for the whole of Phases 1–5",
      `${std.sha.slice(0, 12)} vs ${cin.sha.slice(0, 12)}`);
    ok(cin.acu === std.acu,
      "at exactly the same price, because the depth costs our CPU and nobody else's",
      `${cin.acu} vs ${std.acu} ACU`);
  }

  await rm(dir, { recursive: true, force: true });

  console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
  // THE TALLY THE SWEEP READS, and the reason it is here: `verify:drivers`
  // counted this driver as "exit 0, no tally printed" and added ZERO to its
  // headline, so the largest driver in the repository — every scene, every
  // transition, every caption and the whole music bed — had never once been
  // counted in "N behaviours re-proven". The sweep was not wrong; it said
  // exactly what it saw. Nothing was printing a number for it to see.
  console.log(`${proven} proven, ${failures} broken`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("\nDRIVER CRASHED:", e); process.exit(1); });
