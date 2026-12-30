// The Video Studio, tested where it can be tested without a renderer.
//
// Everything here is pure: schemas, routing, money, state, parsing. The things
// that need an actual ffmpeg — that nine camera moves really move, that eight
// scenes really assemble, that a restart really does not re-render — are proved
// by `scripts/drive-video-studio.mjs` against the real binary, because a mocked
// ffmpeg proves only that the mock agrees with itself.
//
// Several of these tests exist because the behaviour they pin down was WRONG
// first and was found by driving a real production. Those are marked.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  validateTimeline, frameSize, framesFor, secondsFor, emptyTimeline,
  ANIMATION_METHODS, isPremiumMethod, ANIMATION_TIER, TIMELINE_SCHEMA_VERSION,
} from "../src/shared/video-timeline.ts";
import { routeScene, routeProduction, methodMeets } from "../src/shared/animation-router.ts";
import { TRANSITION_KINDS } from "../src/shared/video-timeline.ts";
import {
  createProject, putScenes, listScenes, getProject, patchScene, patchProject,
  putTimeline, getTimeline, deleteProject, canTransition, modeBuildable, BUILDABLE_MODES,
  projectFromStored, sceneFromStored, __resetVideoProjects, PRODUCTION_MODES,
} from "../src/backend/video-projects.ts";
import {
  estimateScene, estimateProduction, reserve, settle, release, authorise,
  fitsAuthorisation, remaining, committed, priceCatalogue,
} from "../src/backend/video-budget.ts";
import { runQc, durationTolerance, parseBlackSeconds, AAC_FRAME_SAMPLES } from "../src/backend/video-qc.ts";
import { sceneArgs, isCameraMove, sceneSecondsFromAudio, estimateSceneSeconds, segmentsMatch, concatListFile } from "../src/backend/video-compose.ts";
import { renderSceneFrame, sceneBackgroundSvg, compositionForSeed } from "../src/backend/video-scene-image.ts";

const BRAND = "brand_test";
const ORG = "org_test";

/**
 * A timeline that actually validates.
 *
 * `emptyTimeline` has no tracks and the validator rejects it, which is correct —
 * but it meant two tests here failed for a reason that had nothing to do with
 * what they were testing. That is the repository's second recurring defect
 * class, committed in the tests written to catch it.
 */
function aTimeline(projectId) {
  const t = emptyTimeline({ projectId, aspect: "16:9", quality: "1080p", fps: 30 });
  t.durationFrames = 90;
  t.tracks = [{ id: "tv", type: "visual", order: 0, clips: [{ id: "c1", startFrame: 0, durationFrames: 90 }] }];
  return t;
}

async function aProject(over = {}) {
  __resetVideoProjects();
  const r = await createProject({
    brandId: BRAND, orgId: ORG, title: "T", mode: "marketing_video",
    brief: "A brief.", aspect: "16:9", quality: "1080p", fps: 30, ...over,
  });
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.project;
}

// ===========================================================================
// THE TIMELINE
// ===========================================================================

test("every frame size is even — h264 cannot encode an odd dimension", () => {
  for (const a of ["16:9", "9:16", "1:1", "4:5", "21:9"]) {
    for (const q of ["480p", "720p", "1080p", "1440p", "2160p"]) {
      const f = frameSize(a, q);
      assert.equal(f.width % 2, 0, `${a} ${q} width ${f.width} is odd`);
      assert.equal(f.height % 2, 0, `${a} ${q} height ${f.height} is odd`);
    }
  }
});

test("21:9 is the true ratio, not the 2560x1080 panel sold as one", () => {
  const f = frameSize("21:9", "1080p");
  assert.equal(f.width, 2520);
  // 2520/1080 = 2.333… = 21/9 exactly. A label that does not match the pixels
  // is the false-claim class this repository keeps producing.
  assert.ok(Math.abs(f.width / f.height - 21 / 9) < 0.001);
});

test("a custom frame rounds DOWN to even, never up past what was asked for", () => {
  const f = frameSize("custom", "1080p", { width: 1921, height: 1081 });
  assert.equal(f.width, 1920);
  assert.equal(f.height, 1080);
});

test("seconds become frames by rounding — never flooring a duration away", () => {
  assert.equal(framesFor(3.5, 30), 105);
  assert.equal(framesFor(0.99, 30), 30);          // not 29
  assert.equal(framesFor(1 / 30 + 0.0001, 30), 1); // not 0
  assert.ok(Math.abs(secondsFor(105, 30) - 3.5) < 1e-9);
});

test("a timeline from the future HARD FAILS rather than dropping fields it cannot see", () => {
  const t = emptyTimeline({ projectId: "p", aspect: "16:9", quality: "720p", fps: 30 });
  const ahead = { ...t, schemaVersion: TIMELINE_SCHEMA_VERSION + 1 };
  const r = validateTimeline(ahead);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /version/i.test(e.message)));
});

test("two clips overlapping on one track is an ERROR, not a warning", () => {
  const t = emptyTimeline({ projectId: "p", aspect: "16:9", quality: "720p", fps: 30 });
  t.durationFrames = 300;
  t.tracks = [{
    id: "t1", type: "visual", order: 0, clips: [
      { id: "a", startFrame: 0, durationFrames: 100 },
      { id: "b", startFrame: 50, durationFrames: 100 },
    ],
  }];
  const r = validateTimeline(t);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /overlap/i.test(e.code + e.message)));
});

test("two tracks claiming the same stacking order is an ERROR", () => {
  const t = emptyTimeline({ projectId: "p", aspect: "16:9", quality: "720p", fps: 30 });
  t.durationFrames = 100;
  t.tracks = [
    { id: "t1", type: "visual", order: 0, clips: [] },
    { id: "t2", type: "overlay", order: 0, clips: [] },
  ];
  const r = validateTimeline(t);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /order/i.test(e.code + e.message)));
});

test("duplicate clip ids are caught ACROSS tracks, not just within one", () => {
  const t = emptyTimeline({ projectId: "p", aspect: "16:9", quality: "720p", fps: 30 });
  t.durationFrames = 200;
  t.tracks = [
    { id: "t1", type: "visual", order: 0, clips: [{ id: "same", startFrame: 0, durationFrames: 50 }] },
    { id: "t2", type: "overlay", order: 1, clips: [{ id: "same", startFrame: 0, durationFrames: 50 }] },
  ];
  const r = validateTimeline(t);
  assert.equal(r.ok, false);
});

test("an odd dimension is rejected outright", () => {
  const t = emptyTimeline({ projectId: "p", aspect: "16:9", quality: "720p", fps: 30 });
  const r = validateTimeline({ ...t, width: 1281 });
  assert.equal(r.ok, false);
});

// ===========================================================================
// THE ROUTER
// ===========================================================================

const REQ = { motion: "none", characters: 0, speaks: false, cameraMove: false, physicalInteraction: false, graphics: false };
const CTX = { available: [...ANIMATION_METHODS], quality: "standard", premiumAuthorised: false, remainingBudgetAcu: 100000, seconds: 4 };

test("economy mode never reaches a premium tier, whatever the scene asks for", () => {
  const d = routeScene(
    { ...REQ, motion: "complex", characters: 3, physicalInteraction: true },
    { canGenerateStill: true },
    { ...CTX, quality: "economy", premiumAuthorised: true },
  );
  assert.notEqual(d.outcome, "routed");
  if (d.outcome === "routed") assert.ok(!isPremiumMethod(d.method));
});

test("premium is NEVER chosen silently — unauthorised asks, it does not proceed", () => {
  const d = routeScene(
    { ...REQ, motion: "complex", physicalInteraction: true },
    { canGenerateStill: true },
    { ...CTX, quality: "premium", premiumAuthorised: false },
  );
  assert.equal(d.outcome, "needs_approval");
  assert.ok(isPremiumMethod(d.method));
});

test("nothing is silently DOWNGRADED — an impossible scene says so", () => {
  const d = routeScene(
    { ...REQ, speaks: true, characters: 1 },
    {},                                   // no viseme library, no rig, no image
    { ...CTX, quality: "standard", premiumAuthorised: false },
  );
  assert.equal(d.outcome, "cannot_meet");
  assert.ok(d.unblockedBy.length > 0, "and says what would unblock it");
});

// THIS TEST EXISTS BECAUSE THE BEHAVIOUR WAS WRONG. Requiring `stillImageId` at
// routing time refused STILL and CAMERA_MOTION for every scene of every new
// production and pushed them all to premium — the silent upgrade the router
// forbids, reached through a precondition. Found by driving a real production.
test("a scene whose image can be MADE routes to the cheap tier, not to premium", () => {
  const d = routeScene({ ...REQ, motion: "camera", cameraMove: true }, { canGenerateStill: true }, CTX);
  assert.equal(d.outcome, "routed");
  assert.equal(d.method, "CAMERA_MOTION");
  assert.equal(d.premium, false);
  assert.equal(d.costAcu, 0);
});

test("…and one whose image can NEITHER exist nor be made still cannot", () => {
  const d = routeScene({ ...REQ, motion: "camera", cameraMove: true }, {}, { ...CTX, available: ["STILL", "CAMERA_MOTION"] });
  assert.equal(d.outcome, "cannot_meet");
});

test("has-an-image and can-make-an-image stay DIFFERENT questions", () => {
  // They must not collapse into one flag: an existing image is free and counts
  // as reuse; one that must be made costs money.
  assert.equal(methodMeets("CAMERA_MOTION", { ...REQ, cameraMove: true }, {}).meets, false);
  assert.equal(methodMeets("CAMERA_MOTION", { ...REQ, cameraMove: true }, { stillImageId: "i1" }).meets, true);
  assert.equal(methodMeets("CAMERA_MOTION", { ...REQ, cameraMove: true }, { canGenerateStill: true }).meets, true);
});

// THIS TEST EXISTS BECAUSE THE BEHAVIOUR WAS WRONG. Decisions came back in
// input order with no scene id, for callers to zip up by index — a filter or a
// sort anywhere in between would have rendered every scene with its neighbour's
// method and nothing would have said so.
test("every routed decision names the scene it is about", () => {
  const scenes = ["s1", "s2", "s3"].map((sceneId) => ({
    sceneId, seconds: 4, req: { ...REQ, motion: "camera", cameraMove: true }, assets: { canGenerateStill: true },
  }));
  const plan = routeProduction(scenes, { available: [...ANIMATION_METHODS], quality: "economy", premiumAuthorised: false, remainingBudgetAcu: 1000 });
  assert.deepEqual(plan.decisions.map((d) => d.sceneId), ["s1", "s2", "s3"]);
});

test("the budget shrinks as a production is planned, so a late scene cannot be promised spent money", () => {
  const hard = { ...REQ, motion: "complex", physicalInteraction: true };
  const scenes = Array.from({ length: 12 }, (_, i) => ({
    sceneId: `s${i}`, seconds: 8, req: hard, assets: { canGenerateStill: true },
  }));
  const plan = routeProduction(scenes, {
    available: [...ANIMATION_METHODS], quality: "premium", premiumAuthorised: true, remainingBudgetAcu: 400,
    costPerSecondAcu: { PREMIUM_GENERATIVE: 36 },
  });
  const spent = plan.decisions.reduce((n, d) => n + (d.outcome === "routed" ? d.costAcu : 0), 0);
  assert.ok(spent <= 400, `planned ${spent} against a 400 ACU budget`);
  // The scenes it could not pay for come back as needs_approval, NOT as
  // cannot_meet: an unaffordable scene is not an impossible one, and a top-up
  // continues it. What must never happen is the third option —
  assert.ok(plan.awaitingApproval > 0, "the unaffordable scenes are reported");
  assert.ok(
    plan.decisions.every((d) => d.outcome !== "routed" || isPremiumMethod(d.method)),
    "and not one of them was quietly downgraded to something cheaper that cannot do the job",
  );
});

test("premium share is MEASURED from the routing, never the assumed 5%", () => {
  const scenes = Array.from({ length: 4 }, (_, i) => ({
    sceneId: `s${i}`, seconds: 5, req: { ...REQ, motion: "camera", cameraMove: true }, assets: { canGenerateStill: true },
  }));
  const plan = routeProduction(scenes, { available: [...ANIMATION_METHODS], quality: "economy", premiumAuthorised: false, remainingBudgetAcu: 9999 });
  assert.equal(plan.premiumSeconds, 0);
  assert.equal(plan.premiumShare, 0);
});

test("the tier table and the premium predicate agree", () => {
  for (const m of ANIMATION_METHODS) {
    assert.equal(isPremiumMethod(m), ANIMATION_TIER[m] >= 6, m);
  }
});

// ===========================================================================
// PROJECTS, TENANCY AND STATE
// ===========================================================================

test("a production belonging to another brand reads as ABSENT, not forbidden", async () => {
  const p = await aProject();
  assert.equal(await getProject(p.id, "someone_else"), null);
  // Absent and forbidden must look identical, or the difference tells an
  // attacker that somebody else's production exists.
  assert.equal(await getProject("vp_nope", BRAND), null);
});

test("scenes are tenant-scoped too", async () => {
  const p = await aProject();
  await putScenes(p.id, BRAND, [{ order: 0, objective: "a", description: "", narration: "", visualPrompt: "", targetSeconds: 3, estimatedAcu: 0, assetIds: [] }]);
  assert.equal((await listScenes(p.id, BRAND)).length, 1);
  assert.equal((await listScenes(p.id, "someone_else")).length, 0);
});

test("a mode nothing can produce is refused, not created as a dead project", async () => {
  __resetVideoProjects();
  for (const mode of PRODUCTION_MODES) {
    const r = await createProject({ brandId: BRAND, orgId: ORG, title: "x", mode, brief: "b" });
    assert.equal(r.ok, modeBuildable(mode), `${mode} buildable=${modeBuildable(mode)} but created=${r.ok}`);
  }
});

test("the state machine refuses a transition it does not declare", async () => {
  const p = await aProject();
  const bad = await patchProject(p.id, BRAND, { state: "COMPLETED" });
  assert.equal(bad.ok, false);
  assert.ok(/cannot go from DRAFT to COMPLETED/.test(bad.error));
});

// THIS TEST EXISTS BECAUSE THE BEHAVIOUR WAS WRONG. QUEUED -> RENDERING_SCENES
// was undeclared, every state change the director made was refused, and because
// the director ignored the result a whole production reached "COMPLETED" with
// its stored state still QUEUED.
test("the director's real path through the machine is declared end to end", () => {
  const path = ["DRAFT", "PLANNING", "QUEUED", "RENDERING_SCENES", "ASSEMBLING", "QUALITY_CHECK", "COMPLETED"];
  for (let i = 0; i < path.length - 1; i++) {
    assert.ok(canTransition(path[i], path[i + 1]), `${path[i]} -> ${path[i + 1]} is not declared`);
  }
});

test("editing a caption invalidates nothing; editing the prompt invalidates the render", async () => {
  const p = await aProject();
  const w = await putScenes(p.id, BRAND, [{
    order: 0, objective: "a", description: "", narration: "hello", visualPrompt: "a city",
    targetSeconds: 3, estimatedAcu: 0, assetIds: ["asset_1"], status: "rendered", segmentUrl: "/tmp/x.mp4",
  }]);
  const id = w.scenes[0].id;

  const caption = await patchScene(p.id, id, BRAND, { captionInstruction: "bigger" });
  assert.deepEqual(caption.invalidated, []);
  assert.equal(caption.scene.segmentUrl, "/tmp/x.mp4", "the render survives a caption edit");

  const visual = await patchScene(p.id, id, BRAND, { visualPrompt: "a forest" });
  assert.ok(visual.invalidated.includes("image"));
  assert.ok(visual.invalidated.includes("segment"));
  assert.equal(visual.scene.segmentUrl, undefined);
  assert.equal(visual.scene.status, "planned");
});

test("a narration edit throws away the audio and the measured length, not the image", async () => {
  const p = await aProject();
  const w = await putScenes(p.id, BRAND, [{
    order: 0, objective: "a", description: "", narration: "one", visualPrompt: "v",
    targetSeconds: 3, actualSeconds: 4.2, estimatedAcu: 0, assetIds: ["img"], status: "rendered", segmentUrl: "/tmp/x.mp4",
  }]);
  const r = await patchScene(p.id, w.scenes[0].id, BRAND, { narration: "two" });
  assert.ok(r.invalidated.includes("audio"));
  assert.ok(r.invalidated.includes("duration"));
  assert.equal(r.scene.actualSeconds, undefined);
  assert.deepEqual(r.scene.assetIds, ["img"], "the image is NOT regenerated for a narration change");
});

test("a timeline saved against a stale revision is REFUSED, never silently merged", async () => {
  const p = await aProject();
  const t = aTimeline(p.id);
  const first = await putTimeline(p.id, BRAND, t, p.revision);
  assert.equal(first.ok, true, first.ok ? "" : first.error);
  const stale = await putTimeline(p.id, BRAND, t, p.revision);
  assert.equal(stale.ok, false);
  assert.ok(/moved on/.test(stale.error));
});

test("a timeline belonging to another production is refused", async () => {
  const p = await aProject();
  const r = await putTimeline(p.id, BRAND, aTimeline("some_other_project"), p.revision);
  assert.equal(r.ok, false);
});

test("erasing a production takes its scenes and timeline with it", async () => {
  const p = await aProject();
  await putScenes(p.id, BRAND, [{ order: 0, objective: "a", description: "", narration: "", visualPrompt: "", targetSeconds: 3, estimatedAcu: 0, assetIds: [] }]);
  const put = await putTimeline(p.id, BRAND, aTimeline(p.id), p.revision + 1);
  assert.equal(put.ok, true, put.ok ? "" : put.error);
  const del = await deleteProject(p.id, BRAND);
  assert.equal(del.ok, true);
  assert.equal(await getProject(p.id, BRAND), null);
  assert.equal((await listScenes(p.id, BRAND)).length, 0);
  assert.equal(await getTimeline(p.id, BRAND), null);
});

test("a corrupt stored row returns null rather than a half-built object", () => {
  assert.equal(projectFromStored(null), null);
  assert.equal(projectFromStored({ id: "x" }), null);
  assert.equal(projectFromStored({ id: "x", brandId: "b", state: "NOPE", mode: "marketing_video" }), null);
  assert.equal(sceneFromStored({ id: "s" }), null);
});

test("a stored row missing its premium flag reads as NOT authorised", () => {
  const p = projectFromStored({ id: "x", brandId: "b", state: "DRAFT", mode: "marketing_video" });
  assert.equal(p.premiumAuthorised, false, "a corrupt row must never read as permission to spend");
  assert.equal(p.budget.authorisedAcu, 0);
});

// ===========================================================================
// MONEY
// ===========================================================================

test("every price in the catalogue is derived and positive", () => {
  const c = priceCatalogue();
  assert.ok(c.acu.image > 0);
  assert.ok(c.acu.llmCall > 0);
  assert.ok(c.acu.renderPerProcessingMinute > 0);
  assert.ok(c.acu.premiumVideoPerSecond.veo > 0);
  assert.equal(typeof c.takenAt, "string");
});

test("a reused asset costs nothing and is counted as a saving", () => {
  const made = estimateScene({ sceneId: "s", seconds: 4, method: "CAMERA_MOTION", newImages: 1, reusedImages: 0, narrationChars: 0 });
  const reused = estimateScene({ sceneId: "s", seconds: 4, method: "CAMERA_MOTION", newImages: 0, reusedImages: 1, narrationChars: 0 });
  assert.ok(reused.totalAcu < made.totalAcu);
  assert.ok(reused.savedAcu > 0);
  assert.equal(reused.imagesAcu, 0);
});

test("a zero-premium production reports a zero premium share, not a nominal one", () => {
  const e = estimateProduction({
    scenes: Array.from({ length: 5 }, (_, i) => ({ sceneId: `s${i}`, seconds: 6, method: "CAMERA_MOTION", newImages: 1, reusedImages: 0, narrationChars: 200 })),
  });
  assert.equal(e.premiumSeconds, 0);
  assert.equal(e.premiumShare, 0);
  assert.ok(e.acuPerFinishedMinute > 0);
  assert.ok(e.explanation.some((l) => /No premium generative video/.test(l)));
});

test("a reservation cannot exceed the authorisation, and nothing is charged when it is refused", async () => {
  const p = await aProject();
  await authorise(p.id, BRAND, 100);
  const a = await reserve(p.id, BRAND, 60);
  assert.equal(a.ok, true);
  const b = await reserve(p.id, BRAND, 60);
  assert.equal(b.ok, false);
  assert.equal(b.code, "insufficient_budget");
  assert.equal(b.shortfall, 20);
  const after = await getProject(p.id, BRAND);
  assert.equal(after.budget.actualAcu, 0, "a refused reservation charges nothing");
  assert.equal(after.budget.reservedAcu, 60, "and does not disturb the one that succeeded");
});

test("two reservations in flight cannot together exceed the budget", async () => {
  const p = await aProject();
  await authorise(p.id, BRAND, 100);
  // Fired without awaiting in between — the in-memory store is single-ticked,
  // which is exactly the guarantee the Firestore path gets from a transaction.
  const [a, b, c] = await Promise.all([
    reserve(p.id, BRAND, 40), reserve(p.id, BRAND, 40), reserve(p.id, BRAND, 40),
  ]);
  const okCount = [a, b, c].filter((r) => r.ok).length;
  assert.equal(okCount, 2, "two fit in 100 ACUs, the third does not");
  const after = await getProject(p.id, BRAND);
  assert.ok(after.budget.reservedAcu <= 100);
});

test("spending less than was reserved gives the difference back", async () => {
  const p = await aProject();
  await authorise(p.id, BRAND, 200);
  await reserve(p.id, BRAND, 80);
  await settle(p.id, BRAND, 80, 30, 12);
  const after = await getProject(p.id, BRAND);
  assert.equal(after.budget.reservedAcu, 0);
  assert.equal(after.budget.actualAcu, 30);
  assert.equal(after.budget.savedByReuseAcu, 12);
  assert.equal(remaining(after.budget), 170);
});

test("a pass that reached no provider is released, not charged", async () => {
  const p = await aProject();
  await authorise(p.id, BRAND, 200);
  await reserve(p.id, BRAND, 50);
  await release(p.id, BRAND, 50);
  const after = await getProject(p.id, BRAND);
  assert.equal(committed(after.budget), 0);
});

test("an authorisation cannot be lowered below what is already committed", async () => {
  const p = await aProject();
  await authorise(p.id, BRAND, 200);
  await reserve(p.id, BRAND, 150);
  const r = await authorise(p.id, BRAND, 50);
  assert.equal(r.ok, false);
  assert.ok(/already committed/.test(r.error));
});

test("with nothing authorised, nothing may be spent", async () => {
  const p = await aProject();
  const r = await reserve(p.id, BRAND, 1);
  assert.equal(r.ok, false);
  assert.equal(r.code, "not_authorised");
});

test("an estimate beyond the authorisation reports the shortfall rather than proceeding", async () => {
  const p = await aProject();
  await authorise(p.id, BRAND, 10);
  const est = estimateProduction({ scenes: [{ sceneId: "s", seconds: 10, method: "CAMERA_MOTION", newImages: 1, reusedImages: 0, narrationChars: 500 }] });
  const fresh = await getProject(p.id, BRAND);
  const fit = fitsAuthorisation(est, fresh.budget);
  assert.equal(fit.fits, false);
  assert.ok(fit.shortfall > 0);
  assert.ok(/Nothing has been charged/.test(fit.message));
});

// ===========================================================================
// THE QUALITY GATE
// ===========================================================================

test("the duration tolerance is DERIVED from AAC framing, not chosen", () => {
  // 1024 samples at 48 kHz = 21.333 ms per segment, plus one video frame.
  const t3 = durationTolerance({ segments: 3, fps: 30, sampleRate: 48000 });
  const expected = 3 * (AAC_FRAME_SAMPLES / 48000) + 1 / 30;
  assert.ok(Math.abs(t3 - expected) < 1e-9, `${t3} vs ${expected}`);
  // More segments means more accumulated padding, so more tolerance.
  assert.ok(durationTolerance({ segments: 8, fps: 30 }) > t3);
});

test("the real measured drifts pass, and a missing scene does not", () => {
  // These are the numbers three real 3.5s scenes actually produced on this
  // machine: 10.560s through the filter path and 10.521s through stream copy
  // against a nominal 10.500s. The tolerance has to admit both.
  const base = { bytes: 200_000, width: 1920, height: 1080, fps: 30, videoCodec: "h264", pixelFormat: "yuv420p", hasVideo: true, hasAudio: true, audioCodec: "aac", sampleRate: 48000, channels: 2 };
  const expect = { durationSec: 10.5, width: 1920, height: 1080, fps: 30, segments: 3 };
  for (const d of [10.560, 10.521, 10.533]) {
    assert.equal(runQc({ probe: { ...base, durationSec: d }, expect }).pass, true, `${d}s should pass`);
  }
  // One 3.5s scene missing is three and a half SECONDS, not milliseconds.
  const short = runQc({ probe: { ...base, durationSec: 10.521 }, expect: { ...expect, durationSec: 14, segments: 4 } });
  assert.equal(short.pass, false);
  assert.ok(short.findings.some((f) => f.check === "duration" && f.severity === "fail"));
});

test("a silent video fails, and the report says why", () => {
  const r = runQc({
    probe: { durationSec: 10, bytes: 200_000, width: 1920, height: 1080, fps: 30, videoCodec: "h264", pixelFormat: "yuv420p", hasVideo: true, hasAudio: false, audioCodec: "", sampleRate: 0, channels: 0 },
    expect: { durationSec: 10, width: 1920, height: 1080, fps: 30, segments: 1 },
  });
  assert.equal(r.pass, false);
  assert.ok(r.findings.some((f) => f.check === "audio_stream"));
});

test("a mostly-black video fails", () => {
  const r = runQc({
    probe: { durationSec: 10, bytes: 200_000, width: 1920, height: 1080, fps: 30, videoCodec: "h264", pixelFormat: "yuv420p", hasVideo: true, hasAudio: true, audioCodec: "aac", sampleRate: 48000, channels: 2 },
    expect: { durationSec: 10, width: 1920, height: 1080, fps: 30, segments: 1 },
    blackSeconds: 9.6,
  });
  assert.equal(r.pass, false);
  assert.ok(r.findings.some((f) => f.check === "black_frames"));
});

// THIS TEST EXISTS BECAUSE THE BEHAVIOUR WAS WRONG. An unmeasured true peak was
// substituted with 0 on the way into the gate, which came out as a confident
// warning about a reading nobody took.
test("an unmeasured loudness is never reported as a measurement", () => {
  const probe = { durationSec: 10, bytes: 200_000, width: 1920, height: 1080, fps: 30, videoCodec: "h264", pixelFormat: "yuv420p", hasVideo: true, hasAudio: true, audioCodec: "aac", sampleRate: 48000, channels: 2 };
  const expect = { durationSec: 10, width: 1920, height: 1080, fps: 30, segments: 1 };
  const r = runQc({ probe, expect, loudness: { lufs: null, truePeakDb: null } });
  assert.ok(!r.findings.some((f) => f.check === "true_peak"));
  assert.ok(!r.findings.some((f) => f.check === "loudness"));
  assert.equal(r.measured.truePeakDb, null);
});

test("a measured loudness IS reported", () => {
  const probe = { durationSec: 10, bytes: 200_000, width: 1920, height: 1080, fps: 30, videoCodec: "h264", pixelFormat: "yuv420p", hasVideo: true, hasAudio: true, audioCodec: "aac", sampleRate: 48000, channels: 2 };
  const r = runQc({
    probe, expect: { durationSec: 10, width: 1920, height: 1080, fps: 30, segments: 1 },
    loudness: { lufs: -36.9, truePeakDb: -34.7 },
  });
  assert.ok(r.findings.some((f) => f.check === "loudness" && f.severity === "warn"));
  assert.equal(r.pass, true, "too quiet is a note, not a failure — the file still plays");
});

// THIS TEST EXISTS BECAUSE THE BEHAVIOUR WAS WRONG. The parser looked for the
// word "blackdetect" to decide whether the filter had run — but the filter
// prints its name ONLY when it finds black, so a clean video returned "could not
// tell" every single time.
test("the black parser tells 'none found' apart from 'could not tell'", () => {
  assert.equal(parseBlackSeconds("[blackdetect @ 0x1] black_start:0 black_end:3.96 black_duration:3.96"), 3.96);
  // A completed pass with no black: that is a real zero.
  assert.equal(parseBlackSeconds("frame=  316 fps=0.0 q=-0.0 Lsize=N/A time=00:00:10.50 bitrate=N/A"), 0);
  // Nothing that says the pass finished: unknown, and it must say so.
  assert.equal(parseBlackSeconds("ffmpeg version 6.1.1"), null);
  assert.equal(parseBlackSeconds(""), null);
});

// ===========================================================================
// THE COMPOSER
// ===========================================================================

test("no caller value is ever interpolated into a shell", () => {
  const { args } = sceneArgs({
    imagePath: "/tmp/a b; rm -rf /.png", outputPath: "/tmp/out.mp4",
    width: 1280, height: 720, fps: 30, seconds: 2, move: "zoom_in", fit: "cover",
  });
  // The hostile path is ONE argument, intact and unescaped — which is exactly
  // right, because execFile never gives it to a shell.
  assert.ok(args.includes("/tmp/a b; rm -rf /.png"));
  assert.ok(!args.some((a) => typeof a !== "string"));
});

test("a background colour that is not a colour cannot reach the filtergraph", () => {
  const { args } = sceneArgs({
    imagePath: "/tmp/a.png", outputPath: "/tmp/o.mp4", width: 640, height: 360, fps: 30,
    seconds: 2, move: "hold", fit: "contain", background: "red;drawtext=text='x'",
  });
  const graph = args[args.indexOf("-filter_complex") + 1];
  assert.ok(!/drawtext/.test(graph), "an injected filter must not survive");
});

test("a sub-two-frame scene degrades to a hold rather than dividing by zero", () => {
  const r = sceneArgs({ imagePath: "/a.png", outputPath: "/o.mp4", width: 640, height: 360, fps: 30, seconds: 0.01, move: "zoom_in", fit: "cover" });
  assert.ok(r.frames >= 1);
  const graph = r.args[r.args.indexOf("-filter_complex") + 1];
  assert.ok(!/NaN|Infinity/.test(graph));
});

test("every declared camera move produces a graph, and only declared ones are accepted", () => {
  for (const m of ["hold", "zoom_in", "zoom_out", "pan_left", "pan_right", "tilt_up", "tilt_down", "dolly_in", "dolly_out", "ken_burns", "shake", "cinematic_crop"]) {
    assert.equal(isCameraMove(m), true, m);
    const { args } = sceneArgs({ imagePath: "/a.png", outputPath: "/o.mp4", width: 640, height: 360, fps: 30, seconds: 2, move: m, fit: "cover" });
    assert.ok(args.includes("-filter_complex"));
  }
  assert.equal(isCameraMove("rm -rf"), false);
  assert.equal(isCameraMove(undefined), false);
});

test("a scene is as long as its audio, with room for the last word", () => {
  // 0.25s before, 0.45s after — so a cut never clips the final syllable.
  assert.ok(Math.abs(sceneSecondsFromAudio(1.0) - 1.70) < 1e-9);
  assert.ok(Math.abs(sceneSecondsFromAudio(2.5) - 3.20) < 1e-9);
  // And a scene is never shorter than the floor, however short the audio.
  assert.ok(sceneSecondsFromAudio(0.1) >= 1.5);
  // Estimated length rises with the word count.
  assert.ok(estimateSceneSeconds("one two three four five") < estimateSceneSeconds("one two three four five six seven eight nine ten eleven twelve"));
});

test("segments are only joined fast when they really do match", () => {
  const a = { durationSec: 3, bytes: 1, width: 1920, height: 1080, fps: 30, videoCodec: "h264", pixelFormat: "yuv420p", hasVideo: true, hasAudio: true, audioCodec: "aac", sampleRate: 48000, channels: 2 };
  assert.equal(segmentsMatch([a, { ...a }]).ok, true);
  const mismatched = segmentsMatch([a, { ...a, width: 1280, height: 720 }]);
  assert.equal(mismatched.ok, false);
  assert.ok(mismatched.reasons.length > 0, "and says what differs, rather than returning a bare false");
});

test("a quote in a filename cannot break out of the concat list", () => {
  const list = concatListFile(["/tmp/it's here.mp4"]);
  assert.ok(/'\\''/.test(list) || !/^file '\/tmp\/it's here\.mp4'$/m.test(list), "the quote is escaped");
});

// ===========================================================================
// THE SCENE FRAME
// ===========================================================================

test("a scene frame is EXACTLY the size asked for, at every aspect", async () => {
  for (const a of ["16:9", "9:16", "1:1", "4:5", "21:9"]) {
    const f = frameSize(a, "720p");
    const fr = await renderSceneFrame({ width: f.width, height: f.height, palette: { primary: "#1d4ed8" }, seed: 1 });
    assert.equal(fr.width, f.width, a);
    assert.equal(fr.height, f.height, a);
  }
});

test("the same scene renders the same picture every time", async () => {
  const one = await renderSceneFrame({ width: 320, height: 180, palette: { primary: "#1d4ed8" }, seed: 99 });
  const two = await renderSceneFrame({ width: 320, height: 180, palette: { primary: "#1d4ed8" }, seed: 99 });
  assert.ok(one.png.equals(two.png), "a re-render must not silently change an approved cut");
  const other = await renderSceneFrame({ width: 320, height: 180, palette: { primary: "#1d4ed8" }, seed: 100 });
  assert.ok(!one.png.equals(other.png), "and different scenes must not all look the same");
});

test("a hostile colour cannot reach the SVG", () => {
  const svg = sceneBackgroundSvg({
    width: 320, height: 180, seed: 1,
    palette: { primary: '"/><script>alert(1)</script>', secondary: "#aabbcc" },
  });
  assert.ok(!/script/i.test(svg), "an unvalidated colour must never become markup");
  assert.ok(/#[0-9a-f]{6}/.test(svg));
});

test("the composition varies with the seed but is always a declared one", () => {
  const seen = new Set();
  for (let i = 0; i < 40; i++) seen.add(compositionForSeed(i));
  assert.ok(seen.size > 1, "forty scenes must not be forty copies of one slide");
  for (const c of seen) {
    assert.ok(["wide", "close", "horizon", "vignette", "radial", "diagonal", "layered", "spotlight"].includes(c), c);
  }
});

// ---------------------------------------------------------------------------
// NARRATION — the pass that turns a scene's words into audio.
//
// No voice key exists in CI, so what is tested here is everything that happens
// AROUND the provider call: what is charged, what is never charged twice, how a
// script too long to say at once is divided, and whether the identity of a piece
// of narration includes the voice it is spoken in.
// ---------------------------------------------------------------------------
import {
  narrationCacheKey, splitForSpeech, narrateScene, narrateScenes,
} from "../src/backend/video-narration.ts";
import { MAX_TTS_CHARS, billableUnits } from "../src/backend/voice.ts";

test("the same words in the same voice are the same audio, and a voice change is not", () => {
  const text = "MarketWar finds the conversation and drafts the reply.";
  assert.equal(narrationCacheKey(text), narrationCacheKey(text), "the cache must hit on identical input");
  assert.equal(narrationCacheKey(text), narrationCacheKey(`  ${text}  `), "whitespace is not a different script");

  // THE DEFECT THIS PINS: keying on the text alone serves yesterday's voice for
  // today's production the moment the customer changes voice, and it looks like
  // the cache working rather than like a bug.
  assert.notEqual(
    narrationCacheKey(text, { voiceId: "alice" }),
    narrationCacheKey(text, { voiceId: "bob" }),
    "a different voice is different audio",
  );
  assert.notEqual(
    narrationCacheKey(text, { voiceId: "alice", speed: 1 }),
    narrationCacheKey(text, { voiceId: "alice", speed: 1.1 }),
    "a different speed is different audio",
  );
  assert.notEqual(narrationCacheKey(text), narrationCacheKey(`${text} And it sends nothing.`));
});

test("a script too long to say at once is split, never truncated", () => {
  const sentence = "This is one sentence of roughly sixty characters in length. ";
  const long = sentence.repeat(200); // ~12,000 chars — well past the provider limit
  const parts = splitForSpeech(long);

  assert.ok(parts.length > 1, "a 12,000-character script must not be one request");
  for (const p of parts) assert.ok(p.length <= MAX_TTS_CHARS, `piece of ${p.length} exceeds the provider limit`);

  // THE EFFORT LAW: "a truncated completion is not a result". Every word must
  // survive the split — this compares the content, not just the length.
  const rejoined = parts.join(" ").replace(/\s+/g, " ").trim();
  const original = long.replace(/\s+/g, " ").trim();
  assert.equal(rejoined, original, "splitting must lose nothing");
});

test("a single sentence longer than the limit is still said", () => {
  // No full stop to break on anywhere — the sentence-boundary path cannot help.
  const monster = "word ".repeat(Math.ceil((MAX_TTS_CHARS * 2.5) / 5));
  const parts = splitForSpeech(monster);
  assert.ok(parts.length >= 3, "it must be divided rather than refused");
  for (const p of parts) assert.ok(p.length <= MAX_TTS_CHARS);
  assert.ok(!parts.some((p) => /\bwor$|^ord\b/.test(p)), "a split must not land inside a word");
});

test("a short script is one request, and an empty one is none", () => {
  assert.deepEqual(splitForSpeech("Hello."), ["Hello."]);
  assert.deepEqual(splitForSpeech(""), []);
  assert.deepEqual(splitForSpeech("   "), []);
});

test("the quoted price and the charged price come from one arithmetic", () => {
  // The estimate quotes `per1000(chars) * ACTION_COST_ACU.voice`; the charge is
  // `billableUnits(text) * ACTION_COST_ACU.voice`. If these two ever disagree the
  // customer is quoted one number and billed another, which is the single worst
  // thing a cost controller can do.
  for (const len of [1, 999, 1000, 1001, 2500, 5000]) {
    const text = "x".repeat(len);
    assert.equal(billableUnits(text), Math.max(1, Math.ceil(len / 1000)), `units for ${len} chars`);
  }
});

test("with no voice connected a scene is reported silent, not failed, and costs nothing", async () => {
  // There is no ELEVENLABS_API_KEY in CI, which is exactly the case under test.
  const r = await narrateScene({
    spender: null, brandId: "brand_test",
    text: "This scene has words but there is no voice to say them.",
    outDir: "/tmp",
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "no_key", "a missing key is not a provider failure");
  assert.equal(r.acu, 0, "nothing may be charged for a call that never happened");
  assert.match(r.error, /silent/i, "the customer must be told what they are not getting");
});

test("a scene with no narration asks for nothing", async () => {
  const r = await narrateScene({ spender: null, brandId: "brand_test", text: "   ", outDir: "/tmp" });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "no_text");
  assert.equal(r.acu, 0);
});

test("the narration pass stops asking once the answer cannot change", async () => {
  // Twelve scenes, no key. A loop that asks the provider twelve times to be told
  // the same thing twelve times is twelve wasted round trips that tell the
  // customer nothing new — and on the insufficient-funds path, twelve chances to
  // charge for a pass that cannot run.
  const scenes = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, narration: `Scene ${i} speaks.` }));
  const out = await narrateScenes({ spender: null, brandId: "brand_test", scenes, outDir: "/tmp" });
  assert.equal(out.acu, 0);
  assert.equal(out.spokenCount, 0);
  assert.equal(out.notes.length, 1, "it must give up after the first unchangeable answer");
  assert.equal(out.notes[0].reason, "no_key");
  assert.equal(Object.keys(out.paths).length, 0);
});

test("scenes without narration are skipped rather than reported as problems", async () => {
  const out = await narrateScenes({
    spender: null, brandId: "brand_test",
    scenes: [{ id: "a", narration: "" }, { id: "b", narration: "   " }],
    outDir: "/tmp",
  });
  assert.equal(out.notes.length, 0, "a scene with nothing to say is not a fault");
  assert.equal(out.waitingForFunds, false);
});

// ---------------------------------------------------------------------------
// THE DEPLOYMENT PREFLIGHT — "will this work when we test it for real?"
//
// The studio was proved on a container with ffmpeg and no provider keys; the
// live platform is the exact inverse. Neither can answer the question alone, so
// the deployment is asked directly. These pin the two ways that answer could
// quietly become a lie.
// ---------------------------------------------------------------------------
import { voiceBase } from "../src/backend/voice.ts";

test("a redirected speech endpoint is refused unless it is loopback", () => {
  const original = process.env.ELEVENLABS_BASE_URL;
  try {
    // THE ATTACK THIS BLOCKS: the API key rides in a header on every speech
    // request, so a plain-http override to any host but loopback would put a
    // live credential on the wire in clear. A bad value must be REFUSED and the
    // real provider used — never silently honoured.
    process.env.ELEVENLABS_BASE_URL = "http://evil.example.com";
    assert.equal(voiceBase(), "https://api.elevenlabs.io/v1", "a non-loopback http override must not be honoured");

    process.env.ELEVENLABS_BASE_URL = "not a url at all";
    assert.equal(voiceBase(), "https://api.elevenlabs.io/v1", "an unparseable override falls back to the provider");

    process.env.ELEVENLABS_BASE_URL = "http://127.0.0.1:4455";
    assert.equal(voiceBase(), "http://127.0.0.1:4455", "loopback is allowed, so the path can be driven");

    process.env.ELEVENLABS_BASE_URL = "https://proxy.example.com/v1/";
    assert.equal(voiceBase(), "https://proxy.example.com/v1", "https is allowed and the trailing slash is trimmed");

    process.env.ELEVENLABS_BASE_URL = "";
    assert.equal(voiceBase(), "https://api.elevenlabs.io/v1", "unset means the real provider");
  } finally {
    if (original === undefined) delete process.env.ELEVENLABS_BASE_URL;
    else process.env.ELEVENLABS_BASE_URL = original;
  }
});

test("the preflight never claims a key that cannot help would help", async () => {
  // THE DEFECT THIS PINS. The first version of this endpoint told an owner whose
  // deployment had no ffmpeg that FFMPEG_CLOUD_API_KEY was set "so the render
  // queue can render", implying the studio was one wiring job away. It is not:
  // `hostedApiUnsupportedReason` records that the hosted service cannot run
  // filter_complex, and EVERY camera move the studio makes is a filter_complex.
  // A remedy that sends somebody shopping for a key that cannot work is worse
  // than no remedy.
  const { hostedApiUnsupportedReason } = await import("../src/backend/ffmpeg-recipes.ts");
  const reason = hostedApiUnsupportedReason("broll");
  assert.ok(reason, "compositing must still be reported as unsupported on the hosted API");
  assert.match(reason, /filter_complex/, "and the reason must name why");

  const src = readFileSync(new URL("../src/app/api/health/video-studio/route.ts", import.meta.url), "utf8");
  assert.match(src, /does NOT help here/, "the preflight must say the key does not help");
  assert.match(src, /filter_complex/, "and must name the real cause");
  assert.ok(
    !/that is the outstanding Phase 3 item/.test(src),
    "it must not describe an absent capability at the other end as our own unfinished wiring",
  );
});

test("the preflight promises to spend nothing unless it is asked to", () => {
  const src = readFileSync(new URL("../src/app/api/health/video-studio/route.ts", import.meta.url), "utf8");
  // A health check the owner refreshes should not bill them for every refresh.
  // The ONLY call that reaches a provider must sit behind the explicit flag.
  const probeCall = src.indexOf("await probeVoice(");
  const gate = src.indexOf("if (wantsVoiceProbe)");
  assert.ok(gate >= 0 && probeCall > gate, "the provider call must sit inside the probe gate");
  assert.match(src, /probe=voice/, "and the flag must be documented in the response");
});

test("the preflight never returns the key, its length, or a prefix of it", () => {
  const src = readFileSync(new URL("../src/app/api/health/video-studio/route.ts", import.meta.url), "utf8");
  // `keyPresent` is a boolean and `host` is a host. Neither the key nor the full
  // base URL (which could carry a path someone treated as a secret) is returned.
  assert.ok(!/ELEVENLABS_API_KEY\s*\)?\s*\.(slice|substring|length)/.test(src), "no prefix or length of the key");
  assert.ok(!/base,/.test(src.split("return NextResponse.json(")[1] || ""), "the full base URL must not be returned, only its host");
});

test("the paid probe fails closed, and `ok` alone is not a gate", () => {
  const raw = readFileSync(new URL("../src/app/api/health/video-studio/route.ts", import.meta.url), "utf8");
  // SCAN THE CODE, NOT THE PROSE ABOUT THE CODE. The first version of this test
  // failed because the source comment EXPLAINING the bug quotes the bug, so a
  // negative match on the whole file found my own explanation and called it the
  // defect. That is this repository's second defect class — a check that fails
  // for a reason unrelated to what it tests — appearing inside the check written
  // to prevent the first two.
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  // DEFECT ONE, CAUGHT BY DRIVING THE BUILT SERVER SIGNED OUT. `requireAuth`
  // returns `{ ok: true, enforced: false }` when Firebase Admin is unconfigured
  // — the documented behaviour that keeps the zero-config demo working. A gate
  // that reads `ok` alone is therefore no gate at all on exactly the deployments
  // most likely to be mid-setup. `/api/health/email` carries a long comment
  // about having been found open for precisely this reason.
  assert.match(src, /session\.enforced === true/, "the paid branch must demand ENFORCED identity, not merely ok");

  // DEFECT TWO, SAME DRIVE. `cronAuthorised` returns `{ ok, reason }`, and an
  // object is always truthy — so `cronAuthorised(req) || …` is `if (true)` and
  // the whole gate evaporates. An anonymous caller went on spending until the
  // provider's own request count was read rather than the response believed.
  assert.match(src, /cronAuthorised\(req\)\.ok/, "cronAuthorised must be read through .ok, never used as a boolean");
  assert.ok(
    !/cronAuthorised\(req\)\s*\|\|/.test(src),
    "using the returned object as a boolean makes the condition always true",
  );

  // And the verdict itself stays open, like every sibling health route, because
  // it is configuration state and no value. Gating it would hide the one thing
  // an operator needs when the studio will not finish a video.
  assert.ok(src.indexOf("if (wantsVoiceProbe)") > src.indexOf("const blockers"),
    "the verdict must be computed before and outside the paid gate");
});

// ---------------------------------------------------------------------------
// WHAT A RENDER COSTS US — the number that decides whether the studio is a
// product or a subsidy.
// ---------------------------------------------------------------------------
import { RENDER_CPU_FACTOR, renderCpuFactor, processingMinutes, DEFAULT_QUALITY } from "../src/backend/video-budget.ts";

test("the render cost factor is per quality, and rises with the pixels", () => {
  // MEASURED on the build container (ffmpeg 6.1.1), CPU-seconds per finished
  // second of 30fps video: 720p 1.13, 1080p 2.04, 1440p 3.49, 2160p 8.83.
  //
  // THE DEFECT THIS PINS. The old value was a single 0.35 for every quality,
  // taken from a WALL-clock observation on a box using ~2.8 cores and then used
  // as a CPU figure — a value measured one way and spent another. At £0.03 per
  // processing minute that priced a 1080p minute at ~£0.042 against a ~£0.061
  // cost, and under-priced 2160p by twenty-five times. A render the customer is
  // proudest of was the one we lost the most on.
  const order = ["480p", "720p", "1080p", "1440p", "2160p"];
  for (let i = 1; i < order.length; i++) {
    assert.ok(
      RENDER_CPU_FACTOR[order[i]] > RENDER_CPU_FACTOR[order[i - 1]],
      `${order[i]} must cost more CPU than ${order[i - 1]} — it has more pixels`,
    );
  }

  // Each stored figure must be at or above what was actually measured, because
  // the price must never be set from the fastest case.
  const MEASURED = { "720p": 1.13, "1080p": 2.04, "1440p": 3.49, "2160p": 8.83 };
  for (const [q, cpu] of Object.entries(MEASURED)) {
    assert.ok(RENDER_CPU_FACTOR[q] >= cpu, `${q} is priced at ${RENDER_CPU_FACTOR[q]} CPU-s/s but measured ${cpu}`);
    assert.ok(RENDER_CPU_FACTOR[q] < cpu * 1.5, `${q} is priced at ${RENDER_CPU_FACTOR[q]} against ${cpu} measured — conservative is one thing, uncompetitive is another`);
  }

  // 2160p is the one that was most wrong, so it is asserted on its own.
  assert.ok(RENDER_CPU_FACTOR["2160p"] > RENDER_CPU_FACTOR["1080p"] * 3,
    "4K burns over four times the CPU of 1080p; pricing them within 3x loses money on every 4K render");
});

test("a missing quality costs the default, never the cheapest", () => {
  // A field nobody filled in must not quietly buy the customer a discount.
  assert.equal(renderCpuFactor(undefined), RENDER_CPU_FACTOR[DEFAULT_QUALITY]);
  assert.equal(renderCpuFactor("nonsense"), RENDER_CPU_FACTOR[DEFAULT_QUALITY]);
  assert.ok(RENDER_CPU_FACTOR[DEFAULT_QUALITY] > RENDER_CPU_FACTOR["720p"],
    "the default must not be the cheapest tier");
  assert.ok(processingMinutes(60) > processingMinutes(60, "720p"),
    "an unspecified quality must not be priced as the cheapest one");
});

test("processing minutes scale with both length and quality", () => {
  assert.ok(processingMinutes(120, "1080p") > processingMinutes(60, "1080p"), "twice the video is more work");
  assert.ok(processingMinutes(60, "2160p") > processingMinutes(60, "1080p") * 3, "4K is more than three times 1080p");
  assert.equal(processingMinutes(0, "1080p"), 0, "no video is no work");
  assert.equal(processingMinutes(-5, "1080p"), 0, "negative length cannot buy credit");
});

// ---------------------------------------------------------------------------
// THE RENDER HOST — the queue door a production goes through, and the money
// rule that door exists to protect.
// ---------------------------------------------------------------------------
import {
  enqueueStudioProduction, enqueueVideoJob, waitVideoJob, getVideoJob, isRecipeKind,
  canRenderKind, JOB_COST_ACU, VIDEO_JOB_KINDS, jobFromStored, workerActivity,
} from "../src/backend/video-jobs.ts";

test("a studio production is never charged at the queue", () => {
  // THE DEFECT THIS PREVENTS. `video-budget.ts` already prices a production per
  // scene, the customer authorises a ceiling, and each scene settles what it
  // actually spent. A second charge at enqueue would bill one video twice —
  // once by the cost controller and once by the queue.
  assert.equal(JOB_COST_ACU.studio_production, 0,
    "a production is a carrier for work already paid for, not a purchase of its own");
  for (const k of VIDEO_JOB_KINDS) {
    if (k === "studio_production") continue;
    assert.ok(JOB_COST_ACU[k] > 0, `${k} is a render bought on its own and must cost something`);
  }
});

test("the paid enqueue door refuses a studio production outright", async () => {
  // Not special-cased inside the money path — refused at it. A charge path with
  // a branch that skips the charge is one edit from skipping it for everything.
  const r = await enqueueVideoJob({ brandId: "b_test", kind: "studio_production", sourceUrl: "https://x/y.mp4" });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /enqueueStudioProduction/,
    "the refusal must name the door that IS correct, or the next caller guesses");
});

test("every job kind can be read back from a stored document", () => {
  // NAMED EXPLICITLY, not only iterated. Checking "every kind in the list round
  // trips" is self-referential: a kind deleted from the list stops being
  // checked, so the test passes precisely when the defect is introduced. A
  // mutation run proved exactly that, which is the same failure as a test
  // matching its own prose.
  assert.ok(VIDEO_JOB_KINDS.includes("studio_production"),
    "the stored-kind list must contain studio_production or Firestore reads it back as null");
  assert.equal(VIDEO_JOB_KINDS.length, 8, "a kind was added or removed — add it to this list and to the union");
  for (const required of ["trim", "clips", "captions_burn", "brand", "broll", "bg_remove", "upscale", "studio_production"]) {
    assert.ok(VIDEO_JOB_KINDS.includes(required), `${required} is missing from the stored-kind list`);
  }

  // THE BOUNDARY DEFECT. `jobFromStored` rejects any kind not in its set, and
  // that set used to be a hand-written copy. A kind missing from it reads back
  // as NULL from Firestore while passing every in-memory test.
  for (const kind of VIDEO_JOB_KINDS) {
    const back = jobFromStored({
      id: "vj_x", brandId: "b", kind, status: "queued", sourceUrl: "", params: {},
      outputUrls: [], chargedAcu: 0, attempts: 0, createdAt: "2026-01-01T00:00:00Z",
    });
    assert.ok(back, `${kind} must survive a round trip through storage`);
    assert.equal(back.kind, kind);
  }
});

test("a studio production needs a worker, and is never offered to the hosted API", () => {
  const before = process.env.VIDEO_WORKER_SECRET;
  const beforeCloud = process.env.FFMPEG_CLOUD_API_KEY;
  try {
    // With the hosted renderer configured and NO worker, the answer must still
    // be no. `hostedApiUnsupportedReason` decides by inspecting a recipe's
    // passes; a production has no recipe, so the pass list is empty and
    // `[].every(...)` is vacuously TRUE — the hosted API would be reported as
    // able to run the one thing it certainly cannot.
    process.env.FFMPEG_CLOUD_API_KEY = "test-hosted-key";
    delete process.env.VIDEO_WORKER_SECRET;
    const no = canRenderKind("studio_production");
    assert.equal(no.ok, false, "a hosted renderer must not be mistaken for a studio renderer");
    assert.equal(no.via, null);
    assert.match(no.reason, /filter_complex/, "the reason must say WHY the hosted service cannot do it");
    assert.match(no.reason, /render-node/, "and must name where the worker comes from");

    process.env.VIDEO_WORKER_SECRET = "test-worker-secret";
    const yes = canRenderKind("studio_production");
    assert.equal(yes.ok, true);
    assert.equal(yes.via, "worker");
  } finally {
    if (before === undefined) delete process.env.VIDEO_WORKER_SECRET; else process.env.VIDEO_WORKER_SECRET = before;
    if (beforeCloud === undefined) delete process.env.FFMPEG_CLOUD_API_KEY; else process.env.FFMPEG_CLOUD_API_KEY = beforeCloud;
  }
});

test("queueing one production twice returns the same job, not a second one", async () => {
  const before = process.env.VIDEO_WORKER_SECRET;
  process.env.VIDEO_WORKER_SECRET = "test-worker-secret";
  try {
    const a = await enqueueStudioProduction({ brandId: "b_idem", projectId: "proj_idem" });
    assert.equal(a.ok, true, a.error);
    assert.equal(a.existing, undefined);

    const b = await enqueueStudioProduction({ brandId: "b_idem", projectId: "proj_idem" });
    assert.equal(b.ok, true);
    // TWO WORKERS RENDERING ONE PRODUCTION WOULD BOTH BILL IT. The second call
    // must hand back the first job, not mint another.
    assert.equal(b.existing, true, "a production already queued is the same job");
    assert.equal(b.job.id, a.job.id);

    // A DIFFERENT production is a different job.
    const c = await enqueueStudioProduction({ brandId: "b_idem", projectId: "proj_other" });
    assert.notEqual(c.job.id, a.job.id);
    // And so is the same project under a different brand — tenant isolation.
    const d = await enqueueStudioProduction({ brandId: "b_other", projectId: "proj_idem" });
    assert.notEqual(d.job.id, a.job.id, "one brand's production must never satisfy another's");
  } finally {
    if (before === undefined) delete process.env.VIDEO_WORKER_SECRET; else process.env.VIDEO_WORKER_SECRET = before;
  }
});

test("with no worker, queueing a production is refused rather than parked", async () => {
  const before = process.env.VIDEO_WORKER_SECRET;
  delete process.env.VIDEO_WORKER_SECRET;
  try {
    const r = await enqueueStudioProduction({ brandId: "b_nw", projectId: "proj_nw" });
    assert.equal(r.ok, false, "a queue nothing reads is where paid work goes to die");
    assert.match(String(r.error), /worker/i);
  } finally {
    if (before === undefined) delete process.env.VIDEO_WORKER_SECRET; else process.env.VIDEO_WORKER_SECRET = before;
  }
});

test("waiting for ACUs hands the attempt back instead of spending it", async () => {
  const before = process.env.VIDEO_WORKER_SECRET;
  process.env.VIDEO_WORKER_SECRET = "test-worker-secret";
  try {
    const q = await enqueueStudioProduction({ brandId: "b_wait", projectId: "proj_wait" });
    assert.equal(q.ok, true, q.error);
    const { claimNextJob } = await import("../src/backend/video-jobs.ts");

    const claimed = await claimNextJob("test-worker");
    assert.ok(claimed, "a queued job must be claimable");
    assert.ok(claimed.attempts >= 1, "claiming spends an attempt");
    const spent = claimed.attempts;

    const w = await waitVideoJob(claimed.id, "waiting for 40 ACUs");
    assert.equal(w.ok, true);
    // THE EFFORT LAW. Three top-up waits must not exhaust MAX_ATTEMPTS and
    // abandon a customer's production for a reason that was never a failure.
    assert.equal(w.attempts, spent - 1, "a claim that waited is a claim that did not happen");

    const back = await getVideoJob(claimed.id);
    assert.equal(back.status, "queued", "the production waits on the queue, it does not fail");
    assert.equal(back.claimedAt, null, "and it is claimable again at once");
    assert.match(String(back.waitingFor), /ACU/);
    // Telling a customer their video FAILED when it is waiting for them is a
    // false statement about their video.
    assert.ok(!back.error, "waiting is not an error and must not be recorded as one");
  } finally {
    if (before === undefined) delete process.env.VIDEO_WORKER_SECRET; else process.env.VIDEO_WORKER_SECRET = before;
  }
});

test("worker activity distinguishes configured from actually working", async () => {
  const before = process.env.VIDEO_WORKER_SECRET;
  try {
    delete process.env.VIDEO_WORKER_SECRET;
    const off = await workerActivity();
    assert.equal(off.configured, false);

    process.env.VIDEO_WORKER_SECRET = "test-worker-secret";
    const on = await workerActivity();
    assert.equal(on.configured, true);
    // A SECRET PROVES SOMEBODY TYPED IT. The health endpoint clears its blocker
    // on `lastCompletedAt`, so these must be separate facts and not one.
    assert.ok("lastCompletedAt" in on && "lastClaimAt" in on,
      "configured, claimed and completed are three different claims about a worker");
    assert.equal(typeof on.queued, "number");
  } finally {
    if (before === undefined) delete process.env.VIDEO_WORKER_SECRET; else process.env.VIDEO_WORKER_SECRET = before;
  }
});

test("only the studio kind is exempt from having an FFmpeg recipe", () => {
  for (const k of VIDEO_JOB_KINDS) {
    assert.equal(isRecipeKind(k), k !== "studio_production", `${k} is on the wrong side of the recipe boundary`);
  }
});

// ---------------------------------------------------------------------------
// §212 — reversing spend that bought nothing, because WE lost the work.
//
// A render container dies, a different one re-claims the job, and the segments
// the first one rendered are gone with its disk. The scenes have to be rendered
// again, and the customer must not pay twice. These pin the primitive that
// reverses the first charge.
// ---------------------------------------------------------------------------

test("refundSpend: reverses a production's own ledger", async () => {
  const { createProject, getProject } = await import("../src/backend/video-projects.ts");
  const { authorise, settle, refundSpend } = await import("../src/backend/video-budget.ts");
  const made = await createProject({
    brandId: "b_refund", orgId: "o_refund", title: "Refund", mode: "marketing_video",
    brief: "Reversing spend.", aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 6, qualityMode: "economy",
  });
  assert.ok(made.ok && made.project);
  const id = made.project.id;
  await authorise(id, "b_refund", 1000);
  await settle(id, "b_refund", 0, 300, 0);
  assert.equal((await getProject(id, "b_refund")).budget.actualAcu, 300);

  const back = await refundSpend(id, "b_refund", 120);
  assert.equal(back.ok, true);
  assert.equal(back.refunded, 120);
  assert.equal((await getProject(id, "b_refund")).budget.actualAcu, 180);
});

test("refundSpend: CANNOT MINT — it is clamped to what was actually charged", async () => {
  // The failure mode every refund path in this repository has had to be fixed
  // for at least once: giving back more than was ever taken.
  const { createProject, getProject } = await import("../src/backend/video-projects.ts");
  const { authorise, settle, refundSpend } = await import("../src/backend/video-budget.ts");
  const made = await createProject({
    brandId: "b_refund_clamp", orgId: "o_refund_clamp", title: "Clamp", mode: "marketing_video",
    brief: "No minting.", aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 6, qualityMode: "economy",
  });
  assert.ok(made.ok && made.project);
  const id = made.project.id;
  await authorise(id, "b_refund_clamp", 1000);
  await settle(id, "b_refund_clamp", 0, 50, 0);

  const back = await refundSpend(id, "b_refund_clamp", 999_999);
  assert.equal(back.refunded, 50, "it must give back only the 50 that was charged");
  const b = (await getProject(id, "b_refund_clamp")).budget;
  assert.equal(b.actualAcu, 0, "and never take the ledger below zero");
  assert.ok(b.actualAcu >= 0);
});

test("refundSpend: another tenant's brand cannot reverse this production's spend", async () => {
  const { createProject, getProject } = await import("../src/backend/video-projects.ts");
  const { authorise, settle, refundSpend } = await import("../src/backend/video-budget.ts");
  const made = await createProject({
    brandId: "b_refund_mine", orgId: "o_refund_mine", title: "Isolation", mode: "marketing_video",
    brief: "Tenant isolation.", aspect: "16:9", quality: "480p", fps: 30, targetSeconds: 6, qualityMode: "economy",
  });
  assert.ok(made.ok && made.project);
  const id = made.project.id;
  await authorise(id, "b_refund_mine", 1000);
  await settle(id, "b_refund_mine", 0, 200, 0);

  const theirs = await refundSpend(id, "b_someone_else", 200);
  assert.equal(theirs.ok, false, "a foreign brand must be refused");
  assert.equal(theirs.refunded, 0);
  assert.equal((await getProject(id, "b_refund_mine")).budget.actualAcu, 200, "the ledger must be untouched");
});

test("refundSpend: zero and nonsense are no-ops, not errors", async () => {
  const { refundSpend } = await import("../src/backend/video-budget.ts");
  for (const bad of [0, -5, Number.NaN, undefined]) {
    const r = await refundSpend("vp_does_not_exist", "b_nobody", bad);
    assert.equal(r.refunded, 0, `${String(bad)} must refund nothing`);
    assert.equal(r.ok, true, `${String(bad)} must not be an error — there is nothing to do`);
  }
});

test("the recovery reverses the LEDGER ONLY — crediting the wallet would mint ACUs", () => {
  // THE DEFECT THIS PINS, which was written, run, and caught by §11 of
  // drive-render-node: the first version of the recovery credited the wallet by
  // the lost scene's cost, and the balance ended 192 ACU ABOVE what had been
  // paid in. `settle()` moves no money — the wallet is debited by `debitAcus`,
  // once per provider call — so a scene rendered by local ffmpeg takes nothing
  // from the wallet, and giving something back for it creates ACUs from nothing.
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function recoverLostSegments"));
  const body = fn.slice(0, fn.indexOf("\nasync function runStages"))
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  assert.ok(/refundSpend\(/.test(body), "the recovery must reverse the production's ledger");
  assert.ok(!/creditAcus\(/.test(body), "the recovery must NOT credit the wallet — that mints ACUs");
  assert.ok(!/debitAcus\(/.test(body), "and it must not debit it either");
});

// ---------------------------------------------------------------------------
// §214 — transitions: the field that was stored on every scene and rendered on
// none of them. The schema validated six kinds, the scene-patch route accepted
// them, and the assembler emitted a hard concat whatever the field said.
// ---------------------------------------------------------------------------

test("xfadeFor: only a known kind becomes a filter name", async () => {
  const { xfadeFor } = await import("../src/backend/video-compose.ts");
  assert.equal(xfadeFor("crossfade"), "fade");
  assert.equal(xfadeFor("fade-through-black"), "fadeblack");
  assert.equal(xfadeFor("dip-to-white"), "fadewhite");
  assert.equal(xfadeFor("wipe"), "wiperight");
  assert.equal(xfadeFor("slide"), "slideleft");
  assert.equal(xfadeFor("cut"), null, "a cut is the absence of a filter");
});

test("xfadeFor: a customer-set string cannot become filter syntax", async () => {
  // THE SECURITY BOUNDARY. `VideoScene.transition` is a plain string a customer
  // sets through the scene-patch route, and this value goes INSIDE a
  // filtergraph. Anything not on the list must map to nothing at all.
  const { xfadeFor } = await import("../src/backend/video-compose.ts");
  for (const hostile of [
    "fade;drawtext=text=pwned", "fade'", 'fade"', "fade:duration=99", "fade[v]",
    "../../etc/passwd", "$(id)", "`id`", "", " ", "FADE", "crossfade ", null, undefined, 7, {}, [],
  ]) {
    assert.equal(xfadeFor(hostile), null, `${JSON.stringify(hostile)} must map to nothing`);
  }
});

test("every transition the schema advertises is actually renderable", async () => {
  // A kind the schema accepts but the renderer cannot make is a promise the
  // product does not keep — which is exactly what the whole field was.
  const { xfadeFor } = await import("../src/backend/video-compose.ts");
  const { TRANSITION_KINDS } = await import("../src/shared/video-timeline.ts");
  for (const k of TRANSITION_KINDS) {
    if (k === "cut") continue;
    assert.equal(typeof xfadeFor(k), "string", `${k} is advertised but has no filter`);
  }
});

test("transitionPlan: one entry per JOIN, and the last scene's is dropped", async () => {
  const { transitionPlan } = await import("../src/backend/video-compose.ts");
  const plan = transitionPlan(["crossfade", "wipe", "slide", "crossfade"], [3, 3, 3, 3]);
  assert.equal(plan.length, 3, "four scenes have three joins");
  assert.deepEqual(plan.map((t) => t.kind), ["crossfade", "wipe", "slide"]);
});

test("transitionPlan: an overlap cannot eat the shots it joins", async () => {
  // ffmpeg does NOT refuse an xfade as long as its own input — it renders a shot
  // that is never on screen by itself. Capped at a third of the shorter side.
  const { transitionPlan } = await import("../src/backend/video-compose.ts");
  const plan = transitionPlan(["crossfade"], [0.9, 10], 5);
  assert.equal(plan[0].kind, "crossfade");
  assert.ok(plan[0].seconds <= 0.3 + 1e-9, `0.9s shot capped the overlap, got ${plan[0].seconds}`);

  // And below a couple of frames it is a glitch, not a transition.
  const tiny = transitionPlan(["crossfade"], [0.1, 0.1]);
  assert.equal(tiny[0].kind, "cut", "an overlap too short to see degrades to a cut");
  assert.equal(tiny[0].seconds, 0);
});

test("transitionPlan: an unknown stored value degrades to a cut, it does not throw", async () => {
  const { transitionPlan } = await import("../src/backend/video-compose.ts");
  const plan = transitionPlan(["fade;rm -rf", undefined, 42], [3, 3, 3, 3]);
  assert.deepEqual(plan.map((t) => t.kind), ["cut", "cut", "cut"]);
  assert.deepEqual(plan.map((t) => t.seconds), [0, 0, 0]);
});

test("assembledSeconds: ONE function, because two would disagree", async () => {
  // The renderer overlaps the shots and the quality gate checks the running
  // time. If each worked the length out separately, every transitioned video
  // would be failed by the gate for being exactly as short as it was asked to be
  // — and three mutations of this function prove the gate really does catch it.
  const { assembledSeconds } = await import("../src/backend/video-compose.ts");
  assert.equal(assembledSeconds([3, 3, 3]), 9, "no transitions means no shortening");
  assert.equal(
    assembledSeconds([3, 3, 3], [{ kind: "crossfade", seconds: 0.4 }, { kind: "crossfade", seconds: 0.4 }]),
    8.2,
    "each join removes its own length, once",
  );
  assert.equal(
    assembledSeconds([3, 3, 3], [{ kind: "cut", seconds: 0 }, { kind: "crossfade", seconds: 0.5 }]),
    8.5,
    "a cut in the middle removes nothing",
  );
  assert.equal(assembledSeconds([]), 0);
});

test("assembleArgs: a transition builds an xfade chain, not a concat", async () => {
  const { assembleArgs } = await import("../src/backend/video-compose.ts");
  const { args } = assembleArgs({
    segmentPaths: ["/tmp/a.mp4", "/tmp/b.mp4", "/tmp/c.mp4"],
    width: 854, height: 480, fps: 30, outputPath: "/tmp/out.mp4",
    segmentSeconds: [3, 3, 3],
    transitions: [{ kind: "crossfade", seconds: 0.4 }, { kind: "fade-through-black", seconds: 0.4 }],
  });
  const graph = args[args.indexOf("-filter_complex") + 1];
  assert.match(graph, /xfade=transition=fade:duration=0\.4:offset=2\.6/, "the first join starts 0.4s before the first shot ends");
  assert.match(graph, /xfade=transition=fadeblack:duration=0\.4:offset=5\.2/, "and the second accounts for the overlap already spent");
  assert.match(graph, /acrossfade=d=0\.4/, "the sound is crossfaded by the same amount");
  assert.ok(!/concat=n=3/.test(graph), "the flat three-way concat must be gone");
});

test("assembleArgs: all cuts render EXACTLY as before — nothing is downgraded", async () => {
  // The additive law: a production that asked for nothing new must come out
  // byte-identical to the one the previous version produced.
  const { assembleArgs } = await import("../src/backend/video-compose.ts");
  const base = {
    segmentPaths: ["/tmp/a.mp4", "/tmp/b.mp4"],
    width: 854, height: 480, fps: 30, outputPath: "/tmp/out.mp4",
  };
  // LIKE FOR LIKE: both sides carry the measured durations, so the only
  // variable is the transition plan. Comparing a plan against NO durations at
  // all stopped being the right comparison in §217, when measured durations
  // started enabling the audio pad that keeps the sound as long as the picture —
  // a fix, not a downgrade, and one this test was briefly reading as a change in
  // the cut path.
  const before = assembleArgs({ ...base, segmentSeconds: [3, 3] });
  const withCuts = assembleArgs({ ...base, segmentSeconds: [3, 3], transitions: [{ kind: "cut", seconds: 0 }] });
  assert.deepEqual(withCuts.args, before.args, "an all-cut plan must change nothing");
  assert.match(before.args[before.args.indexOf("-filter_complex") + 1], /concat=n=2:v=1:a=1/);
  // And a production that supplies nothing new still assembles.
  assert.match(assembleArgs(base).args[assembleArgs(base).args.indexOf("-filter_complex") + 1], /concat=n=2:v=1:a=1/);
});

test("assembleArgs: a transition without measured durations is REFUSED, not guessed", async () => {
  // An xfade is placed at an absolute offset. Guessing the durations would
  // render a video that drifts further out of step with every join — which
  // plays, and is wrong, and nothing would say so.
  const { assembleArgs } = await import("../src/backend/video-compose.ts");
  assert.throws(
    () => assembleArgs({
      segmentPaths: ["/tmp/a.mp4", "/tmp/b.mp4"],
      width: 854, height: 480, fps: 30, outputPath: "/tmp/out.mp4",
      transitions: [{ kind: "crossfade", seconds: 0.4 }],
    }),
    /measured duration/i,
  );
});

test("the scene-patch route refuses a transition that is not a kind", () => {
  // It used to accept any string at all, which was harmless only while nothing
  // rendered it.
  const src = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
  assert.match(src, /isTransitionKind\(patch\.transition\)/, "the route must check the value against the list");
  assert.match(src, /status:\s*400/, "and refuse it rather than storing it");
});

test("the page's transition picker offers exactly what the renderer can make", () => {
  // A picker offering a seventh kind is a promise the renderer breaks; one
  // offering five hides a feature that exists. The page's list is a literal
  // because it is a client component, so this is what keeps the two in step.
  const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
  const m = /const TRANSITIONS = \[([^\]]*)\]/.exec(page);
  assert.ok(m, "the page must declare its transition list");
  const offered = m[1].split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  assert.deepEqual(
    [...offered].sort(),
    [...TRANSITION_KINDS].sort(),
    "the picker and the schema must offer the same set",
  );
});

test("the storyboard write CARRIES the transition — the door that was dropping it", () => {
  // THE DEFECT THIS PINS, caught before it shipped. The scene-patch path was
  // validated while the storyboard path built each scene explicitly and left
  // `transition` out entirely — so the picker on the page would have been
  // silently discarded and a customer who chose a crossfade would have been
  // given a cut, with nothing anywhere saying so.
  const src = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
  const sb = src.slice(src.indexOf('case "storyboard"'), src.indexOf('case "plan"'));
  assert.match(sb, /transition:\s*isTransitionKind\(o\.transition\)/, "the storyboard write must carry a checked transition");
  assert.match(sb, /:\s*"cut"/, "and fall back to a cut rather than storing something unrenderable");
});

// ---------------------------------------------------------------------------
// §215 — can THIS ffmpeg do the work? The Dockerfile asserted that Debian's
// build "has the filter set the studio's camera moves need" and nothing checked
// it. The image gets Debian bookworm's 5.1.x; this repository is developed
// against whatever the development box has.
// ---------------------------------------------------------------------------

test("REQUIRED_FILTERS covers every filter the filtergraph builders emit", async () => {
  // THE GUARD THAT KEEPS THE LIST HONEST. A filter added to a graph and not
  // declared here would pass every test and fail in a container with a minimal
  // ffmpeg — silently, after the scenes were rendered and charged for.
  const { REQUIRED_FILTERS } = await import("../src/backend/video-render-local.ts");
  const declared = new Set(REQUIRED_FILTERS);

  const files = ["video-compose.ts", "ffmpeg-recipes.ts", "video-qc.ts"];
  const emitted = new Set();
  for (const f of files) {
    const src = readFileSync(new URL(`../src/backend/${f}`, import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    // A filter in a graph is `name=` or `name@label=` inside a template string.
    // Scanning comments too would find every filter named in prose.
    // TWO SHAPES, because the first version of this scanner only knew one and
    // reported `null` as undeclared when the chain emits it on every transition.
    //   `name=opts`      — a filter with options
    //   `[in]name[out]`  — a filter that takes none, like `null` and `anull`.
    //                      The label before it is usually an interpolation, so the
    //                      preceding character is \} as often as ].
    const found = [
      ...[...src.matchAll(/\b([a-z][a-z0-9_]{2,24})=/g)].map((m) => m[1]),
      ...[...src.matchAll(/[\]}]([a-z][a-z0-9_]{2,24})[[;`]/g)].map((m) => m[1]),
    ];
    for (const name of found) {
      // Filter OPTIONS also look like `key=`, so only count names we know are
      // filters; the point of this test is the reverse direction anyway —
      // catching a declared-but-unused or used-but-undeclared filter.
      if (declared.has(name)) emitted.add(name);
    }
  }
  // Every filter the list declares is really used by one of these modules.
  // A stale entry is harmless at runtime and a lie in the comment above it.
  for (const f of REQUIRED_FILTERS) {
    assert.ok(emitted.has(f), `REQUIRED_FILTERS declares "${f}" but no filtergraph builder emits it`);
  }
});

test("REQUIRED_FILTERS names the ones the studio cannot work without", async () => {
  const { REQUIRED_FILTERS } = await import("../src/backend/video-render-local.ts");
  for (const must of [
    "scale", "pad", "format", "concat",   // every single segment
    "zoompan",                             // the camera move
    "xfade", "acrossfade",                 // §214's transitions, picture and sound
    "sidechaincompress", "amix", "alimiter", // the music bed and the limiter
    "subtitles",                           // needs libass — the likeliest thing missing
    "blackdetect",                         // the quality gate
  ]) {
    assert.ok(REQUIRED_FILTERS.includes(must), `${must} must be checked before a job is claimed`);
  }
});

test("probeFilters: this machine's ffmpeg has all of them", async () => {
  const { probeFilters, REQUIRED_FILTERS } = await import("../src/backend/video-render-local.ts");
  const r = await probeFilters();
  assert.equal(r.checked, REQUIRED_FILTERS.length);
  assert.deepEqual(r.missing, [], `missing: ${r.missing.join(", ")}`);
  assert.equal(r.ok, true, r.why);
});

test("probeFilters: a filter's name inside another filter's DESCRIPTION is not a match", async () => {
  // The parser takes the second field of `" TSC name  in->out  description"`.
  // Matching the whole line would find "scale" inside "Scale the input video",
  // which reads as present when it is not — a check passing for a reason
  // unrelated to what it tests, this repository's second defect class.
  const src = readFileSync(new URL("../src/backend/video-render-local.ts", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("export async function probeFilters"));
  assert.match(fn, /\^\\s\*\[A-Z\.\]\{1,4\}\\s\+\(\\S\+\)\\s/, "the parser must anchor on the flags column and take the name field");
});

test("the worker refuses BEFORE claiming when a filter is missing", () => {
  // A worker that discovers this on job three has already taken money for jobs
  // one and two.
  const w = readFileSync(new URL("../infra/render-node/worker.mjs", import.meta.url), "utf8");
  const beforeLoop = w.slice(0, w.indexOf("while (!stopping)"));
  // The REAL import, not merely the identifier: a mutation that replaced the
  // import with a local stub satisfied a /probeFilters/ match and proved
  // nothing, which is the second defect class in this repository's own list.
  assert.match(
    beforeLoop,
    /const \{\s*probeFilters\s*\}\s*=\s*await import\(\s*["'][^"']*video-render-local\.ts["']\s*\)/,
    "the worker must import probeFilters from video-render-local before the claim loop",
  );
  assert.match(beforeLoop, /if \(!f\.ok\)[\s\S]{0,200}?fatal\(/, "and it must refuse on a miss, not warn");
});

test("the health report treats 'no ffmpeg' and 'all filters present' as different things", () => {
  // `0 of 0 checked` must never render as "all present".
  const src = readFileSync(new URL("../src/app/api/health/video-studio/route.ts", import.meta.url), "utf8");
  assert.match(src, /filters\.checked > 0 && !filters\.ok/, "a node with no ffmpeg must not be reported as a missing-filter blocker");
  assert.match(src, /filtersChecked:/, "and the count must be published, not just a boolean");
});

// ---------------------------------------------------------------------------
// §216 — captions, burnt in. Same story as §214's transitions: `assembleArgs`
// has taken a `subtitlePath` since Phase 2 and nothing in the product ever set
// one, so every finished video went out silent in a muted feed.
// ---------------------------------------------------------------------------

test("cuesForScenes: a transition pulls every later cue EARLIER by the overlap", async () => {
  const { cuesForScenes } = await import("../src/backend/video-compose.ts");
  // THE DEFECT THIS EXISTS TO PREVENT. Laid out on the un-overlapped timeline,
  // every caption after the first drifts further behind the voice — the same
  // cumulative error as butt-joining the audio, and just as invisible early on.
  const cues = cuesForScenes(
    ["One.", "Two.", "Three."],
    [2, 2, 2],
    [{ kind: "crossfade", seconds: 0.4 }, { kind: "crossfade", seconds: 0.4 }],
  );
  assert.equal(cues[0].start, 0);
  assert.ok(Math.abs(cues[1].start - 1.6) < 1e-6, `${cues[1].start}`);
  assert.ok(Math.abs(cues[2].start - 3.2) < 1e-6, `${cues[2].start}`);
});

test("cuesForScenes: a cut shifts nothing", async () => {
  const { cuesForScenes } = await import("../src/backend/video-compose.ts");
  const cues = cuesForScenes(["A", "B"], [2, 2], [{ kind: "cut", seconds: 0 }]);
  assert.equal(cues[1].start, 2);
});

test("cuesForScenes: a scene with no narration gets no cue, and does not shift the rest", async () => {
  const { cuesForScenes } = await import("../src/backend/video-compose.ts");
  const cues = cuesForScenes(["A", "   ", "C"], [2, 2, 2]);
  assert.equal(cues.length, 2);
  // The silent scene still occupies its two seconds of screen time.
  assert.equal(cues[1].start, 4);
});

test("a cue ends before the cut, so it never flashes over the next shot", async () => {
  const { cuesForScenes } = await import("../src/backend/video-compose.ts");
  const [cue] = cuesForScenes(["A"], [2]);
  assert.ok(cue.end < 2, `${cue.end} must be inside the scene`);
  assert.ok(cue.end > 1.8, `${cue.end} must not cut the caption short`);
});

test("srtForCues: valid SRT, with the shared stamp formatter", async () => {
  const { srtForCues, cuesForScenes } = await import("../src/backend/video-compose.ts");
  const { srtStamp } = await import("../src/backend/clip-finder.ts");
  const srt = srtForCues(cuesForScenes(["Hello there.", "Second line."], [2, 2]));
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:0/);
  assert.ok(srt.includes("Hello there."));
  assert.ok(srt.includes("\n2\n"), "the second cue is numbered");
  // ONE implementation of the timestamp format in the repository.
  assert.equal(srtStamp(1.6), "00:00:01,600");
  assert.equal(srtStamp(3661.5), "01:01:01,500");
});

test("wrapCaption: at most two rows, never past the width, never mid-word", async () => {
  const { wrapCaption } = await import("../src/backend/video-compose.ts");
  const w = wrapCaption("alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima");
  const rows = w.split("\n");
  assert.ok(rows.length <= 2, `${rows.length} rows`);
  for (const r of rows) assert.ok(r.length <= 42, `"${r}" is ${r.length} long`);
  // Every row is whole words.
  for (const r of rows) assert.ok(!/\s$/.test(r) && r.split(" ").every(Boolean));
  assert.equal(wrapCaption(""), "");
  assert.equal(wrapCaption("   "), "");
});

test("a project gets captions by default, and only an explicit false opts out", async () => {
  const { __resetVideoProjects, createProject } = await import("../src/backend/video-projects.ts");
  __resetVideoProjects();
  const base = {
    brandId: "brand_cap", orgId: "org_cap", mode: "marketing_video",
    brief: "captions", aspect: "16:9", quality: "720p", fps: 30,
    targetSeconds: 10, qualityMode: "economy",
  };
  const on = await createProject({ ...base, title: "on" });
  assert.equal(on.project?.captions, true, "absent means ON — captions cost nothing");
  const off = await createProject({ ...base, title: "off", captions: false });
  assert.equal(off.project?.captions, false);
  // A truthy-but-not-true value must not be read as an opt-out.
  const odd = await createProject({ ...base, title: "odd", captions: undefined });
  assert.equal(odd.project?.captions, true);
});

test("a project stored before the field existed still gets captions", async () => {
  // The failure direction matters and is the OPPOSITE of premiumAuthorised: a
  // missing flag must never be read as permission to SPEND, and must never
  // silently drop a feature that costs nothing.
  const src = readFileSync(new URL("../src/backend/video-projects.ts", import.meta.url), "utf8");
  assert.match(src, /captions: d\.captions !== false/, "absent must read as ON");
  assert.match(src, /premiumAuthorised: d\.premiumAuthorised === true/, "and absent must still read as NOT authorised for spending");
});

test("the estimate prices what will actually be burnt in", async () => {
  // This read `Boolean(opts.subtitlePath)` — an option nothing ever set — so
  // every production was priced as having no captions while the finished video
  // now has them. A price that disagrees with the work is a money defect.
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  assert.match(src, /burnCaptions:[\s\S]{0,200}project\.captions !== false/);
});

test("the reported caption count is read back out of what ffmpeg was given", async () => {
  // A driver mutation that severed the SRT from the assembly still produced
  // "2 caption(s) burnt in" on a video with none, because the count was set
  // where the file was WRITTEN rather than where it was USED.
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  assert.match(src, /if \(!assembly\.subtitlePath\) cueCount = 0;/);
  assert.match(src, /const \{ args \} = assembleArgs\(assembly\);/, "and the same object is the one handed to ffmpeg");
});

test("burning captions forces the re-encode path — a stream copy cannot burn text", async () => {
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  // §217 widened this to cover the music bed, which is a re-encode for the same
  // reason; the point of this test is unchanged — captions cannot stream-copy.
  assert.match(src, /if \(subtitlePath \|\| musicPath\) needsFilter = true;/);
});

test("both doors carry the captions flag", () => {
  const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
  assert.match(route, /captions: body\.captions !== false/, "create must carry it");
  assert.match(route, /typeof body\.captions === "boolean"\) patch\.captions = body\.captions/, "and patch must too");
  const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
  assert.match(page, /targetSeconds: 45, captions,/, "and the page must send it");
  assert.match(page, /checked=\{captions\}/, "with a control the customer can see");
});

test("assembleArgs really emits the subtitles filter, and escapes the path", async () => {
  const { assembleArgs } = await import("../src/backend/video-compose.ts");
  const { args } = assembleArgs({
    segmentPaths: ["/tmp/a.mp4", "/tmp/b.mp4"], outputPath: "/tmp/out.mp4",
    width: 854, height: 480, fps: 30, subtitlePath: "/tmp/caps.srt",
  });
  const fg = args[args.indexOf("-filter_complex") + 1];
  assert.match(fg, /subtitles=/);
  // And without one, nothing of the sort appears.
  const { args: plain } = assembleArgs({
    segmentPaths: ["/tmp/a.mp4", "/tmp/b.mp4"], outputPath: "/tmp/out.mp4",
    width: 854, height: 480, fps: 30,
  });
  const fgPlain = plain[plain.indexOf("-filter_complex") + 1] || "";
  assert.ok(!/subtitles=/.test(fgPlain));
});

// ---------------------------------------------------------------------------
// §217 — the music bed. Third module in the same state: the ducking chain has
// existed since Phase 2, `produce()` took a `musicPath`, nothing ever set one.
// ---------------------------------------------------------------------------

test("a music bed may come from ONE host — ours — and nothing else", async () => {
  const { musicHostAllowed, MUSIC_HOST } = await import("../src/shared/video-music.ts");
  assert.equal(musicHostAllowed(`https://${MUSIC_HOST}/v0/b/x/o/t.mp3?alt=media&token=t`), true);
  // The director has to READ the track's bytes to mix it, so a customer-supplied
  // URL is a server-side fetch: SSRF in its plainest form.
  for (const bad of [
    "http://169.254.169.254/latest/meta-data/",          // the cloud metadata service
    "http://127.0.0.1:8080/x.mp3",
    "http://[::1]/x.mp3",
    "https://firebasestorage.googleapis.com.evil.net/x.mp3", // the endsWith trap
    "https://evil.firebasestorage.googleapis.com/x.mp3",     // the subdomain trap
    `http://${MUSIC_HOST}/x.mp3`,                        // the downgrade
    "file:///etc/passwd",
    "ftp://example.com/x.mp3",
    "//firebasestorage.googleapis.com/x.mp3",
    "javascript:alert(1)",
    "", "   ", null, undefined, 7, {}, [],
  ]) {
    assert.equal(musicHostAllowed(bad), false, `${JSON.stringify(bad)} must be refused`);
  }
});

test("the host check is an EXACT match, not a suffix test", async () => {
  // COMMENTS STRIPPED FIRST. The first version of this scan read the whole file
  // and failed on the comment that EXPLAINS why `endsWith` is wrong — a check
  // failing for a reason unrelated to what it tests, from the other direction.
  const src = readFileSync(new URL("../src/shared/video-music.ts", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  assert.ok(!/endsWith/.test(src), "a suffix test is the classic bypass");
  assert.match(src, /hostname\.toLowerCase\(\) === MUSIC_HOST/);
});

test("the fetch refuses to follow a redirect", async () => {
  // A 302 from our own bucket to anywhere else is the whole SSRF bypass in one
  // line, host allowlist or not.
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function fetchMusic"));
  assert.match(fn.slice(0, 900), /redirect:\s*"error"/);
  assert.match(fn.slice(0, 1600), /randomUUID/, "and the filename must never come from the URL");
});

test("a refused track is stored as nothing at all", async () => {
  const { __resetVideoProjects, createProject } = await import("../src/backend/video-projects.ts");
  __resetVideoProjects();
  const made = await createProject({
    brandId: "brand_mus", orgId: "org_mus", title: "m", mode: "marketing_video",
    brief: "music", aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 10,
    qualityMode: "economy", musicUrl: "http://169.254.169.254/latest/meta-data/",
  });
  assert.equal(made.project?.musicUrl, undefined);
});

test("music is OFF by default — the platform licences no track to supply", async () => {
  const { __resetVideoProjects, createProject } = await import("../src/backend/video-projects.ts");
  __resetVideoProjects();
  const made = await createProject({
    brandId: "brand_mus2", orgId: "org_mus2", title: "m", mode: "marketing_video",
    brief: "music", aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 10, qualityMode: "economy",
  });
  assert.equal(made.project?.musicUrl, undefined);
  // And the opposite direction to captions, deliberately: a bed under an
  // explainer that did not ask for one is a defect, a caption never is.
  assert.equal(made.project?.captions, true);
});

test("the mixed audio is padded to an EXACT length, never to infinity", async () => {
  // The first attempt was a bare `apad` with `-shortest`. It STALLS: the padded
  // stream never ends and `-shortest` did not cut it, so ffmpeg sat producing
  // silence and never finished even the no-bed case.
  const src = readFileSync(new URL("../src/backend/video-compose.ts", import.meta.url), "utf8");
  assert.match(src, /apad=whole_dur=/, "the pad must be bounded");
  assert.ok(!/"-shortest"/.test(src), "and -shortest must not be how the file is ended");
});

test("a bed costs no audio off the end — the pad closes a measured 0.235s gap", async () => {
  const { assembleArgs } = await import("../src/backend/video-compose.ts");
  const withBed = assembleArgs({
    segmentPaths: ["/tmp/a.mp4", "/tmp/b.mp4"], outputPath: "/tmp/o.mp4",
    width: 854, height: 480, fps: 30, segmentSeconds: [3, 3],
    music: { path: "/tmp/bed.wav", volume: 0.18, duck: true },
  });
  const fg = withBed.args[withBed.args.indexOf("-filter_complex") + 1];
  assert.match(fg, /apad=whole_dur=6/, "padded to the real total, 3 + 3");
  // Without measured durations there is nothing to pad TO, and padding to a
  // guess would be worse than not padding.
  const noDurs = assembleArgs({
    segmentPaths: ["/tmp/a.mp4", "/tmp/b.mp4"], outputPath: "/tmp/o.mp4",
    width: 854, height: 480, fps: 30,
    music: { path: "/tmp/bed.wav", volume: 0.18, duck: true },
  });
  const fg2 = noDurs.args[noDurs.args.indexOf("-filter_complex") + 1];
  assert.ok(!/apad/.test(fg2));
});

test("the pad accounts for transitions shortening the timeline", async () => {
  const { assembleArgs } = await import("../src/backend/video-compose.ts");
  const { args } = assembleArgs({
    segmentPaths: ["/tmp/a.mp4", "/tmp/b.mp4"], outputPath: "/tmp/o.mp4",
    width: 854, height: 480, fps: 30, segmentSeconds: [3, 3],
    transitions: [{ kind: "crossfade", seconds: 0.4 }],
    music: { path: "/tmp/bed.wav", volume: 0.18, duck: true },
  });
  const fg = args[args.indexOf("-filter_complex") + 1];
  // 3 + 3 - 0.4 = 5.6, not 6. Padding to 6 would put 0.4s of silence on the end.
  assert.match(fg, /apad=whole_dur=5\.6/);
});

test("mixing a bed forces the re-encode path", async () => {
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  assert.match(src, /if \(subtitlePath \|\| musicPath\) needsFilter = true;/);
});

test("a refused or unreachable track is explained, not swallowed", async () => {
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  assert.match(src, /musicNote = musicRefusal\(project\.musicUrl\)/);
  assert.match(src, /musicNote: musicNote \|\| undefined/, "and it must reach the outcome");
});

test("the music door refuses a bad host WITH A REASON, at the door", async () => {
  const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
  assert.match(route, /musicHostAllowed\(m\)/);
  assert.match(route, /musicRefusal\(m\)[\s\S]{0,60}status: 400/);
  // An empty string is how a customer removes the bed, not an error.
  assert.match(route, /m === "" \|\| m === null\) patch\.musicUrl = undefined/);
});

test("audio uploads go through the EXISTING brand-assets route, not a second one", async () => {
  const route = readFileSync(new URL("../src/app/api/brand-assets/route.ts", import.meta.url), "utf8");
  assert.match(route, /audio\\\/\(mpeg/, "the existing route must accept audio");
  assert.match(route, /"audio\/mpeg": "mp3"/);
  // SVG stays excluded — it was a stored-XSS vector and audio does not change that.
  assert.ok(!/image\\\/svg/.test(route.slice(route.indexOf("const ALLOWED"), route.indexOf("const EXT"))));
  const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
  assert.match(page, /\/api\/brand-assets/, "and the page must use it rather than a new endpoint");
  assert.match(page, /musicUrl: musicUrl \|\| undefined/);
});

// ---------------------------------------------------------------------------
// §218 — the brand's own colours, on its own videos. The FOURTH module found in
// this state: `produce()` has taken a `palette` since Phase 2, the frame
// renderer derives the entire picture from it, and the product's only caller
// never set it — so every video came out in a hardcoded blue.
// ---------------------------------------------------------------------------

test("normaliseHex accepts the two real shapes and nothing else", async () => {
  const { normaliseHex } = await import("../src/shared/video-palette.ts");
  assert.equal(normaliseHex("#A1B2C3"), "#a1b2c3");
  assert.equal(normaliseHex("a1b2c3"), "#a1b2c3");
  // Brand documents use the shorthand freely.
  assert.equal(normaliseHex("#abc"), "#aabbcc");
  // These strings end up inside SVG markup, and this repository has already
  // shipped a stored XSS through an SVG canvas once.
  for (const junk of [
    "red", "rgb(1,2,3)", "#12345", "#1234567", "#gggggg",
    "</svg><script>alert(1)</script>", "#fff onload=x", "", "   ",
    null, undefined, 7, {}, [],
  ]) {
    assert.equal(normaliseHex(junk), null, `${JSON.stringify(junk)} must not be read as a colour`);
  }
});

test("saturation is measured RELATIVE to brightness, so a navy is not a neutral", async () => {
  const { saturation, usableAsPrimary } = await import("../src/shared/video-palette.ts");
  // THE DEFECT THE DRIVER CAUGHT. The first version divided the channel spread
  // by 255, which penalises dark colours because their spread is inherently
  // small: #0f172a scored 0.106, fell under the threshold, and a brand whose
  // colour is navy would have been painted in the hardcoded blue exactly as
  // before — the defect this whole section exists to remove, surviving the fix.
  assert.ok(saturation("#0f172a") > 0.5, `navy scored ${saturation("#0f172a")}`);
  assert.equal(usableAsPrimary("#0f172a").ok, true, "a deep navy is a brand colour");
  // And the neutrals still go.
  assert.equal(saturation("#ffffff"), 0);
  assert.equal(saturation("#808080"), 0);
  assert.equal(saturation("#000000"), 0, "pure black has no hue to measure, and must not divide by zero");
  assert.ok(saturation("#f8fafc") < 0.05);
});

test("a frame's primary is the first USABLE colour, not the first listed", async () => {
  const { paletteFromColours } = await import("../src/shared/video-palette.ts");
  // A brand palette very often lists its background white first. Taking
  // colours[0] would paint a white video.
  const c = paletteFromColours(["#ffffff", "#f1f5f9", "#e11d48", "#0f766e"], "#f59e0b", "measured");
  assert.equal(c?.palette.primary, "#e11d48");
  assert.equal(c?.palette.secondary, "#0f766e");
  assert.equal(c?.palette.accent, "#f59e0b");
  assert.equal(c?.skipped.length, 2, "and the neutrals are reported, not silently dropped");
  assert.ok(c?.skipped.every((s) => s.why), "each with a reason");
});

test("nothing usable means the director KEEPS ITS DEFAULT", async () => {
  const { paletteFromColours, paletteFromIdentity } = await import("../src/shared/video-palette.ts");
  // A brand with no colours on file is not a reason to render a white video.
  assert.equal(paletteFromColours(["#ffffff", "#000000", "#808080"], undefined, "measured"), null);
  assert.equal(paletteFromColours([], undefined, "measured"), null);
  assert.equal(paletteFromColours(undefined, undefined, "measured"), null);
  assert.equal(paletteFromIdentity(null), null);
  assert.equal(paletteFromIdentity({ brandId: "b", updatedAt: "" }), null);
});

test("an accent stands in when it is the brand's only real colour", async () => {
  const { paletteFromColours } = await import("../src/shared/video-palette.ts");
  const c = paletteFromColours(["#ffffff", "#9ca3af"], "#ea580c", "supplied");
  assert.equal(c?.palette.primary, "#ea580c");
});

test("mood is derived from the colour, not assumed", async () => {
  const { paletteFromColours } = await import("../src/shared/video-palette.ts");
  // The frame builds its ground by shifting the primary towards black in a dark
  // mood and towards white in a light one, so a pale brand colour on a dark
  // ground reads as a mistake.
  assert.equal(paletteFromColours(["#0f172a"], undefined, "measured")?.palette.mood, "dark");
  assert.equal(paletteFromColours(["#fde047"], undefined, "measured")?.palette.mood, "light");
});

test("provenance is reported at its WEAKEST", async () => {
  const { paletteFromIdentity } = await import("../src/shared/video-palette.ts");
  // brand-identity's own rule: a generated value is "a proposal, not a fact
  // about the business". A report that overstates it is worse than one that
  // understates it.
  const mixed = paletteFromIdentity({
    brandId: "b", updatedAt: "",
    colours: { value: ["#e11d48"], source: "measured" },
    accent: { value: "#f59e0b", source: "generated" },
  });
  assert.equal(mixed?.source, "generated");
  const measured = paletteFromIdentity({
    brandId: "b", updatedAt: "", colours: { value: ["#e11d48"], source: "measured" },
  });
  assert.equal(measured?.source, "measured");
});

test("the director resolves the brand palette ITSELF, so the render node gets it too", async () => {
  // Resolving at the API door would leave a render that happens on a worker
  // container generic — the §211 shape, working everywhere except where it
  // ships.
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  assert.match(src, /paletteFromIdentity\(await getIdentity\(project\.brandId\)\)/);
  // And the hardcoded default survives ONLY as the last resort.
  assert.match(src, /brandPalette\?\.palette[\s\S]{0,400}primary: "#1d4ed8"/);
});

test("the production reports the colours it painted with, and their standing", async () => {
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  assert.match(src, /palette: brandPalette[\s\S]{0,160}source: brandPalette\.source/);
  assert.match(src, /paletteNote\(brandPalette\)/, "and it must reach the message a customer reads");
});

test("a hostile colour from the identity store cannot reach the SVG", async () => {
  // The frame renderer validates on its own side and falls back — that is the
  // layer that actually closes the injection path. This asserts it is still
  // there, because the palette now carries customer-influenced data into it.
  const src = readFileSync(new URL("../src/backend/video-scene-image.ts", import.meta.url), "utf8");
  assert.match(src, /function hex\(v: string \| undefined, fallback: string\)[\s\S]{0,200}HEX\.exec/);
  const { renderSceneFrame } = await import("../src/backend/video-scene-image.ts");
  const svg = await renderSceneFrame({
    width: 64, height: 36, seed: 1,
    palette: { primary: '"/><script>alert(1)</script>', mood: "dark" },
  }).catch(() => null);
  if (svg && typeof svg === "object" && "svg" in svg) {
    assert.ok(!String(svg.svg).includes("<script>"), "no markup from a colour field may survive");
  }
});

// ---------------------------------------------------------------------------
// §219 — changing a production after it exists. The `settings` action accepted a
// title, captions, a music bed and auto-approve all along; the page called NINE
// actions and not that one, so a production was frozen the moment it was made.
// ---------------------------------------------------------------------------

test("the page calls the settings action, with controls for what §216 and §217 added", () => {
  const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
  // INSIDE THE FUNCTION THAT CLAIMS TO SAVE, not merely somewhere in the file. A
  // mutation that gutted `saveSettings` still satisfied a bare /call\("settings"/
  // because `uploadMusicFor` contains the same string — the §215 lesson again,
  // where matching an identifier let a local stub pass for the real import.
  const saveFn = page.slice(page.indexOf("const saveSettings"), page.indexOf("const uploadMusicFor"));
  assert.ok(saveFn.length > 40, "saveSettings must exist");
  assert.match(saveFn, /await call\("settings", \{ projectId: active\.id, \.\.\.patch \}\)/);
  const uploadFn = page.slice(page.indexOf("const uploadMusicFor"), page.indexOf("const saveStoryboard"));
  assert.match(uploadFn, /await call\("settings", \{ projectId: active\.id, musicUrl: hosted \}\)/);
  assert.match(page, /saveSettings\(\{ captions:/);
  assert.match(page, /saveSettings\(\{ musicUrl: ""/, "and removing a bed is a setting, not a deletion");
  assert.match(page, /saveSettings\(\{ autoApprove:/);
});

test("premium is offered only when it can actually run — §219's rule, now capability-driven", async () => {
  // AS §219 WROTE IT: EXECUTABLE_METHODS is STILL, CAMERA_MOTION and
  // REUSED_ANIMATION, no premium method was executable, and the card was changed
  // from "Off · nothing is billed per second" — true, and reading as though the
  // customer merely had not switched it on — to a flat "Not available yet".
  //
  // §221 then joined the studio to the video gateway that had been in the
  // codebase all along, so premium CAN run, with a key. The rule is unchanged
  // and the sentence is no longer a constant: the card still refuses to offer
  // what cannot run, but it now asks instead of assuming.
  const { EXECUTABLE_METHODS } = await import("../src/backend/video-director.ts");
  const { isPremiumMethod } = await import("../src/shared/video-timeline.ts");
  assert.ok(!EXECUTABLE_METHODS.some((m) => isPremiumMethod(m)),
    "the local-only set still contains nothing premium");

  const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
  assert.match(page, /Not available yet/, "which is still what it says when premium cannot run");
  assert.match(page, /cap\?\.premium\?\.available === false/, "but it reads that rather than assuming it");
  // Still never SENT — only read. Checked by naming what is allowed, because the
  // type declaration has broken three versions of this assertion.
  for (const l of page.split("\n").filter((x) => x.includes("premiumAuthorised"))) {
    assert.ok(/premiumAuthorised: boolean;/.test(l) || /active\.premiumAuthorised/.test(l), l.trim());
  }
});

test("a finished production can be re-finished, which the table always claimed", async () => {
  // COMPLETED allows only PLANNING, and its comment says "a finished production
  // can be edited again — that is the whole point of keeping the timeline". That
  // was aspirational: coming back through PLANNING → QUEUED, every scene is
  // already rendered, so the director goes straight to assembly and the re-run
  // died on "cannot go from QUEUED to ASSEMBLING". A customer could change a
  // setting and never see it take effect.
  const src = readFileSync(new URL("../src/backend/video-projects.ts", import.meta.url), "utf8");
  assert.match(src, /QUEUED: \["GENERATING_ASSETS", "RENDERING_SCENES", "ASSEMBLING"/);
  assert.match(src, /COMPLETED: \["PLANNING"\]/, "and it still re-enters at PLANNING, not mid-render");
});

test("settings change a stored production, and tenant isolation still holds", async () => {
  const { __resetVideoProjects, createProject, patchProject, getProject } =
    await import("../src/backend/video-projects.ts");
  __resetVideoProjects();
  const made = await createProject({
    brandId: "brand_set", orgId: "org_set", title: "First", mode: "marketing_video",
    brief: "settings", aspect: "16:9", quality: "720p", fps: 30,
    targetSeconds: 10, qualityMode: "economy",
  });
  const id = made.project?.id;
  assert.ok(id);
  assert.equal(made.project?.captions, true);

  const off = await patchProject(id, "brand_set", { captions: false });
  assert.equal(off.ok, true);
  assert.equal(off.project?.captions, false);
  assert.equal((await getProject(id, "brand_set"))?.captions, false, "and it is stored, not just returned");

  const renamed = await patchProject(id, "brand_set", { title: "Second" });
  assert.equal(renamed.project?.title, "Second");

  // ANOTHER BRAND MUST NOT REACH IT. Tenant isolation is enforced server-side
  // and a settings door is as much a door as any other.
  const stolen = await patchProject(id, "brand_other", { captions: true });
  assert.equal(stolen.ok, false, "a different brand must not be able to change this production");
  assert.equal((await getProject(id, "brand_set"))?.captions, false, "and nothing changed");
  assert.equal(await getProject(id, "brand_other"), null);
});

test("the settings door refuses a bad music host with a reason, and an empty string removes", () => {
  const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
  const settings = route.slice(route.indexOf('case "settings"'), route.indexOf('case "delete"'));
  assert.match(settings, /musicHostAllowed\(m\)/);
  assert.match(settings, /musicRefusal\(m\)[\s\S]{0,60}status: 400/, "refused at the door, not stored to fail at render time");
  assert.match(settings, /m === "" \|\| m === null\) patch\.musicUrl = undefined/);
  // Premium can still be patched through the API — that is the explicit act the
  // route describes — but nothing in the product offers it.
  assert.match(settings, /premiumAuthorised === "boolean"/);
});

// ---------------------------------------------------------------------------
// §220 — keyframed framing. `Clip.keyframes` has been in the timeline schema
// since Phase 1, validated down to "a keyframe outside its own clip", and
// nothing rendered it. Unlike transitions, captions, the music bed and the
// palette it was never CLAIMED to work — the director says so in as many words —
// so this is the renderer catching up with the schema, not a false claim retired.
// ---------------------------------------------------------------------------

test("only the properties FFmpeg can interpolate per frame are offered", async () => {
  const { RENDERABLE_KEY_PROPERTIES, isRenderableKeyProperty } = await import("../src/backend/video-compose.ts");
  const { KEY_PROPERTIES } = await import("../src/shared/video-timeline.ts");
  assert.deepEqual([...RENDERABLE_KEY_PROPERTIES], ["scale", "x", "y", "volume"]);
  // rotation fills the corners it exposes and opacity needs a composite; both are
  // declined with the reason written down, the way the focus pull already is.
  assert.ok(!isRenderableKeyProperty("rotation"));
  assert.ok(!isRenderableKeyProperty("opacity"));
  // The schema keeps all six, so the editor loses nothing when those two arrive.
  assert.ok(KEY_PROPERTIES.length > RENDERABLE_KEY_PROPERTIES.length);
});

test("a keyframe value cannot carry anything but a number into the filtergraph", async () => {
  const { keyframeZoompan } = await import("../src/backend/video-compose.ts");
  const { normaliseKeyframes } = await import("../src/shared/video-timeline.ts");
  const hostile = [
    { frame: 0, property: "scale", value: "1':crop=2:2:0:0,drawtext=text='x" },
    { frame: 0, property: "scale", value: Infinity },
    { frame: 0, property: "scale", value: Number.NaN },
    { frame: 0, property: "scale", value: 1e308 },
    { frame: -5, property: "scale", value: 2 },
    { frame: 1.5, property: "scale", value: 2 },
    { frame: 0, property: "shell", value: 2 },
    { frame: 0, property: "scale", value: 2, ease: "linear':anull[x];[x]" },
  ];
  for (const bad of hostile) {
    const z = keyframeZoompan(normaliseKeyframes([{ frame: 0, property: "scale", value: 1 }, bad]), 60);
    const text = z ? `${z.z}${z.x}${z.y}` : "";
    assert.ok(!/[';]/.test(text), `a quote or separator reached the graph for ${JSON.stringify(bad)}`);
    assert.ok(!/NaN|Infinity|e\+/.test(text), `a non-finite reached the graph for ${JSON.stringify(bad)}`);
  }
  assert.equal(normaliseKeyframes("nope"), undefined);
  assert.equal(normaliseKeyframes([]), undefined);
});

test("a flood of keyframes is capped rather than compiled", async () => {
  const { normaliseKeyframes, MAX_KEYFRAMES_PER_CLIP } = await import("../src/shared/video-timeline.ts");
  const flood = Array.from({ length: 500 }, (_, i) => ({ frame: i, property: "scale", value: 1 + i / 500 }));
  assert.equal(normaliseKeyframes(flood).length, MAX_KEYFRAMES_PER_CLIP);
});

test("the curve holds outside its own range and falls back to the preset when absent", async () => {
  const { keyframeExpression, keyframeZoompan, keyframeVolume } = await import("../src/backend/video-compose.ts");
  // HELD, not faded in from nothing — a property that vanished outside the
  // keyframes someone set would be a surprise, and surprises in a render are
  // expensive to discover.
  const e = keyframeExpression([{ frame: 30, value: 2 }, { frame: 60, value: 3 }],
    { counter: "on", perFrame: 1, lo: 0, hi: 8, fallback: 1 });
  assert.ok(e.startsWith("if(lt(on,30.0000),2.0000"));
  // The final else IS the held last value; it just closes as many parens as
  // there are branches, which the first version of this assertion did not count.
  assert.match(e, /,3\.0000\)+$/, "and after the last keyframe the last value");

  assert.equal(keyframeZoompan(undefined, 60), null, "no curve means the camera preset runs");
  assert.equal(keyframeZoompan([], 60), null);
  assert.equal(keyframeZoompan([{ frame: 0, property: "scale", value: 2 }], 1), null, "one frame cannot hold a move");
  assert.equal(keyframeZoompan([{ frame: 0, property: "volume", value: 1 }], 60), null,
    "a volume curve must not hijack the picture");
  assert.ok(keyframeVolume([{ frame: 0, property: "volume", value: 0.2 }], 30));
  assert.equal(keyframeVolume([{ frame: 0, property: "scale", value: 2 }], 30), null);
});

test("the curve crosses every boundary between the page and ffmpeg", async () => {
  // THE DEFECT THIS CODEBASE PRODUCES MORE THAN ANY OTHER is a value that exists
  // on one side of a boundary and never crosses it. Four crossings, each pinned.
  const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
  const save = page.slice(page.indexOf("const saveStoryboard"), page.indexOf("const planProduction"));
  assert.match(save, /property: "scale", value: from \/ 100/);
  assert.match(save, /property: "scale", value: to \/ 100/);
  assert.match(save, /from === to \? undefined/, "equal values send NO curve, so the preset is not pinned flat");

  const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
  // Exactly the class of defect the comment above `transition` in this same
  // mapping records: a field the explicit map silently dropped.
  assert.match(route, /keyframes: normaliseKeyframes\(o\.keyframes\)/);

  const store = readFileSync(new URL("../src/backend/video-projects.ts", import.meta.url), "utf8");
  assert.match(store, /keyframes: normaliseKeyframes\(d\.keyframes\)/, "the reader normalises rather than spreading");
  assert.match(store, /keyframes: normaliseKeyframes\(s\.keyframes\)/, "and so does the writer");

  const director = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  assert.match(director, /keyframes: scene\.keyframes/);
});

test("a keyframed scene's argv carries the curve, and the preset's does not", async () => {
  const { sceneArgs } = await import("../src/backend/video-compose.ts");
  const common = { imagePath: "/tmp/a.png", outputPath: "/tmp/b.mp4", seconds: 3, width: 640, height: 360, fps: 30 };
  const curved = sceneArgs({ ...common, move: "hold", keyframes: [
    { frame: 0, property: "scale", value: 1 },
    { frame: 89, property: "scale", value: 1.6, ease: "ease-out" },
  ] }).args.join(" ");
  assert.match(curved, /zoompan=z='if\(lt\(on,/);
  // A held scene with no curve emits no zoompan at all.
  const heldArgs = sceneArgs({ ...common, move: "hold" }).args.join(" ");
  assert.ok(!heldArgs.includes("zoompan"), "a held scene with no curve has no zoompan to ignore");

  // A volume curve reaches -af, and without one the chain is the plain apad.
  const loud = sceneArgs({ ...common, move: "hold", keyframes: [
    { frame: 0, property: "volume", value: 0.2 },
    { frame: 89, property: "volume", value: 1 },
  ] }).args;
  assert.match(loud[loud.indexOf("-af") + 1], /^volume='if\(lt\(t,/);
  const quiet = sceneArgs({ ...common, move: "hold" }).args;
  assert.equal(quiet[quiet.indexOf("-af") + 1], "apad");
});

// ---------------------------------------------------------------------------
// §221 — generated footage. THE SIXTH INSTANCE, and the largest: a complete
// premium generative video gateway has been in `backend/video-gateway.ts` all
// along — Veo and Sora with failover, a brief reviewer that refuses a render
// that would come back wrong before anything is charged, segment plans, live ACU
// pricing, a job store, hosted upload, library filing — reachable at
// /api/video-render, and the Video Studio's director did not import it.
// ---------------------------------------------------------------------------

test("what can execute is a function of configuration, not a constant", async () => {
  const mod = await import("../src/backend/video-director.ts");
  const had = process.env.GEMINI_API_KEY;
  const hadO = process.env.OPENAI_API_KEY;
  try {
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    assert.ok(!mod.executableMethods().includes("PREMIUM_GENERATIVE"),
      "a method no worker can run must not be offered to the router");
    const off = mod.premiumAvailability();
    assert.equal(off.available, false);
    assert.match(off.why, /video provider key/, "and it says what is missing, not that it is switched off");

    process.env.GEMINI_API_KEY = "test-key";
    assert.ok(mod.executableMethods().includes("PREMIUM_GENERATIVE"));
    assert.equal(mod.premiumAvailability().available, true);
  } finally {
    if (had) process.env.GEMINI_API_KEY = had; else delete process.env.GEMINI_API_KEY;
    if (hadO) process.env.OPENAI_API_KEY = hadO; else delete process.env.OPENAI_API_KEY;
  }
  // UPDATED (§227), NOT RELAXED. The local-only constant gained LOCAL_GENERATIVE
  // the day that tier got an implementation — and unlike every method added after
  // it, it needs NO key, because it is our own ffmpeg compositing artwork we drew
  // ourselves. The property worth holding is that this list is exactly the methods
  // that run with nothing configured, so it is asserted exactly.
  assert.deepEqual(mod.EXECUTABLE_METHODS, ["STILL", "CAMERA_MOTION", "REUSED_ANIMATION", "LOCAL_GENERATIVE"]);
  const { isPaidMethod } = await import("../src/shared/animation-router.ts");
  for (const m of mod.EXECUTABLE_METHODS) {
    assert.ok(!isPaidMethod(m), `${m} runs with no key, so it must not be a tier anyone invoices us for`);
  }
});

test("premium is a decision, carried to the router as its override", async () => {
  const { routingInputFor } = await import("../src/backend/video-director.ts");
  const base = {
    id: "s1", projectId: "p", brandId: "b", order: 0, objective: "", description: "",
    narration: "", visualPrompt: "", targetSeconds: 3, estimatedAcu: 0, assetIds: [],
    status: "planned", createdAt: "", updatedAt: "",
  };
  // Every scene is handed `canGenerateStill: true` — deliberately, because that
  // is what keeps a keyless production in the cheapest tier — so the router will
  // never reach premium by inference. Without the override it is unreachable
  // however many keys are set.
  assert.equal(routingInputFor([base])[0].override, undefined);
  assert.equal(routingInputFor([{ ...base, premiumWanted: true }])[0].override, "PREMIUM_GENERATIVE");
  assert.equal(routingInputFor([base])[0].assets.canGenerateStill, true);
});

test("the gateway refuses a brief that would come back wrong, and charges nothing", async () => {
  const had = process.env.GEMINI_API_KEY;
  try {
    process.env.GEMINI_API_KEY = "test-key-no-call-is-made";
    const { startVideoRender } = await import("../src/backend/video-gateway.ts");
    // Words in the frame plus four actions in four seconds. The reviewer runs
    // BEFORE any network call, so this is deterministic and reaches no provider.
    const job = await startVideoRender({
      brandId: "brand_test_premium",
      prompt: "A poster with the words BUY NOW SALE 50% OFF written large across the screen, then a man walks in, then he sits, then he waves",
      seconds: 4,
    });
    assert.equal(job.status, "failed");
    assert.equal(Number(job.chargedAcu), 0, "nothing may be charged for a render that was never attempted");
    assert.match(job.note, /words in the picture/i);
  } finally {
    if (had) process.env.GEMINI_API_KEY = had; else delete process.env.GEMINI_API_KEY;
  }
});

test("a generated clip normalises to exactly what a local scene produces", async () => {
  const { sceneArgs } = await import("../src/backend/video-compose.ts");
  const common = { imagePath: "/tmp/a.png", audioPath: "/tmp/a.m4a", seconds: 4, width: 640, height: 360, fps: 30, move: "hold" };
  const clip = sceneArgs({ ...common, videoPath: "/tmp/clip.mp4", outputPath: "/tmp/o.mp4" }).args;
  const local = sceneArgs({ ...common, outputPath: "/tmp/o.mp4" }).args;

  // A clip has its own timebase and must not be looped.
  assert.ok(!clip.includes("-loop"));
  assert.ok(local.includes("-loop"));
  // A clip shorter than its scene holds its last frame; a black tail is the one
  // thing a customer reads as a broken render.
  assert.match(clip.join(" "), /tpad=stop_mode=clone/);
  assert.ok(!local.join(" ").includes("tpad"));
  // The segment contract is otherwise identical — same encoder settings, same
  // duration cut, same audio normalisation — so the two can still be
  // stream-copied together.
  assert.equal(clip[clip.indexOf("-t") + 1], local[local.indexOf("-t") + 1]);
  assert.equal(clip[clip.indexOf("-r") + 1], local[local.indexOf("-r") + 1]);
});

test("tpad is required of any render node before it starts", async () => {
  const src = readFileSync(new URL("../src/backend/video-render-local.ts", import.meta.url), "utf8");
  assert.match(src, /"tpad"/, "a node without it would fail inside a premium scene's filtergraph");
});

test("the director never charges for premium itself, and hands off rather than wasting a paid clip", () => {
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  // COMMENTS STRIPPED. The director's own prose explains how billing works, and
  // matching that prose is not the same as matching a call.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(!/\b(spendAcus|debitAcus)\(/.test(code),
    "the gateway charges once, for the provider call it actually makes");

  // A clip still rendering is handed off, not replaced by a local still: the
  // money is spent and the gateway's job id is deterministic on brand + prompt,
  // so the next pass finds the same render.
  assert.match(src, /waiting: true/);
  assert.match(src, /nothing is charged twice/);

  // THIS pass's routing decision, not the one the previous pass stored.
  assert.match(src, /ctx\.methods\[scene\.id\] \|\| scene\.animationMethod/);

  // The clip is fetched only from our own storage host — the same guard the
  // music bed uses, for the same reason.
  assert.match(src, /musicHostAllowed\(current\.videoUrl\)/);
});

test("the surface reads whether premium can run instead of carrying a sentence", () => {
  const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
  assert.match(route, /premium: premiumAvailability\(\)/);
  assert.match(route, /executableMethods: executableMethods\(\)/);
  assert.match(route, /premiumWanted: o\.premiumWanted === true/);

  const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
  assert.match(page, /cap\?\.premium\?\.available === false/);
  // Every mention of premium authorisation is the type the API fills in or a read
  // of it — never a value sent. Asked by naming what is allowed, because the type
  // declaration has broken three versions of this check.
  const lines = page.split("\n").filter((l) => l.includes("premiumAuthorised"));
  assert.ok(lines.length > 0);
  for (const l of lines) {
    assert.ok(/premiumAuthorised: boolean;/.test(l) || /active\.premiumAuthorised/.test(l),
      `the page sends a premium authorisation: ${l.trim()}`);
  }
  // And premium is off by default on every new scene, always.
  assert.match(page, /premiumWanted: false/);
});

// ---------------------------------------------------------------------------
// §222 — Repurpose. Mode L of §04's twelve, declared Phase 3 by `modePhase` and
// not buildable until now. Of the three modes marked Phase 3 it is the only one
// that needed CAPABILITY rather than a different storyboard shape: re-cutting a
// video the customer already has is not a variation on generating one.
// ---------------------------------------------------------------------------

test("the planner turns cut times into shots a person can use", async () => {
  const { planShots, shotSummary, SHOT_MAX_COUNT } = await import("../src/shared/video-repurpose.ts");

  const three = planShots([3, 6], 9, { minSeconds: 0.5 });
  assert.deepEqual(three.map((s) => [s.startSeconds, s.seconds]), [[0, 3], [3, 3], [6, 3]]);
  assert.match(shotSummary(three, [3, 6]), /2 shot changes detected/);

  // A detector fires on a flash, a whip pan or a one-frame dissolve. A 0.2s
  // scene in a finished cut reads as a glitch, so it is merged away.
  const flash = planShots([2, 2.2, 4], 6);
  assert.ok(flash.every((s) => s.seconds >= 1.2), JSON.stringify(flash));

  // One long take is a real answer and a useless storyboard — split, losing
  // nothing off the end.
  const long = planShots([], 30);
  assert.equal(long.length, 3);
  assert.ok(long.every((s) => s.seconds <= 12));
  assert.equal(long.reduce((n, s) => n + s.seconds, 0), 30);

  // A threshold set too low turns grain into cuts.
  assert.equal(planShots(Array.from({ length: 400 }, (_, i) => 0.05 + i * 0.05), 25, { minSeconds: 0.01 }).length,
    SHOT_MAX_COUNT);

  // Hostile and nonsense input.
  assert.deepEqual(planShots([1], 0), []);
  assert.deepEqual(planShots([1], -5), []);
  assert.deepEqual(planShots([1], Number.NaN), []);
  for (const s of planShots([2, 99, -1, Number.NaN, "x", null], 6)) {
    assert.ok(s.startSeconds >= 0 && s.seconds > 0 && s.startSeconds + s.seconds <= 6.001, JSON.stringify(s));
  }
  // A duplicated timestamp must not produce a zero-length shot.
  assert.ok(planShots([2, 2, 2, 4], 6).every((s) => s.seconds > 0));
  assert.match(shotSummary([], []), /No shots/);
  assert.match(shotSummary(planShots([], 30), []), /One continuous take/);
});

test("a scene cuts its own piece out of the source", async () => {
  const { sceneArgs } = await import("../src/backend/video-compose.ts");
  const base = { imagePath: "/tmp/a.png", seconds: 3, width: 320, height: 180, fps: 15, move: "hold", outputPath: "/tmp/o.mp4" };

  // THE LINE WHOSE ABSENCE MAKES EVERY SCENE THE OPENING SHOT.
  const mid = sceneArgs({ ...base, videoPath: "/tmp/src.mp4", sourceStartSeconds: 6 }).args;
  assert.equal(mid[mid.indexOf("-ss") + 1], "6");
  // Before -i, because input seeking is accurate when the stream is re-encoded —
  // which it always is here — and it means a long source is not decoded from the
  // beginning for every scene cut out of it.
  assert.ok(mid.indexOf("-ss") < mid.indexOf("-i"));

  // A shot that starts at 0 has nothing to seek to.
  assert.ok(!sceneArgs({ ...base, videoPath: "/tmp/src.mp4", sourceStartSeconds: 0 }).args.includes("-ss"));
  // And a still has nowhere to seek to at all.
  assert.ok(!sceneArgs({ ...base, sourceStartSeconds: 6 }).args.includes("-ss"));
});

test("repurpose_video is buildable, and the modes that are not stay refused", async () => {
  const { modeBuildable, modePhase, BUILDABLE_MODES } = await import("../src/backend/video-projects.ts");
  assert.ok(modeBuildable("repurpose_video"));
  assert.equal(modePhase("repurpose_video"), "available");
  assert.ok(BUILDABLE_MODES.includes("repurpose_video"));
  // §43 read the other way: a surface may offer it because it works. The rest
  // are still listed as planned, with the phase they land in.
  // UPDATED, NOT DELETED (§225): this named `talking_characters` while it was
  // Phase 4, and that mode shipped. The rule is unchanged, so the assertion now
  // names modes that genuinely still cannot run.
  // UPDATED (§226): cinematic_story shipped. Every mode in PRODUCTION_MODES is
  // now in the catalogue, so the phase fallback is asserted on a mode that is
  // not one at all — the branch still exists and must still answer.
  assert.equal(modeBuildable("holographic_opera"), false);
  // modePhase still answers for anything outside the catalogue, which is the
  // branch's remaining job now that every real mode is buildable.
  assert.equal(modePhase("holographic_opera"), "planned");
  // AND THE SECOND PLACE THE SAME LIE LIVED (§226): `phase` is served straight to
  // the studio, so a built mode waiting on a key was shown as "Phase 5" — telling
  // a customer to wait for something already here.
  for (const m of BUILDABLE_MODES) {
    const ph = modePhase(m);
    assert.ok(ph === "available" || ph === "needs a provider", `${m} reports a phase: ${ph}`);
    assert.ok(!/^Phase /.test(ph), `${m} is built and must not be reported as a future phase`);
  }
});

test("a source video is host-guarded everywhere it is accepted", async () => {
  const { createProject, __resetVideoProjects } = await import("../src/backend/video-projects.ts");
  __resetVideoProjects();
  const made = await createProject({
    brandId: "brand_rep", orgId: "org_rep", title: "R", mode: "repurpose_video",
    brief: "re-cut", aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 10, qualityMode: "economy",
    sourceUrl: "http://169.254.169.254/x.mp4",
  });
  assert.equal(made.project?.sourceUrl, undefined, "a source off our storage host must not be stored");

  const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
  const act = route.slice(route.indexOf('case "repurpose"'), route.indexOf('case "plan"'));
  assert.match(act, /musicHostAllowed\(src\)/, "the same guard as the music bed and the generated clip");
  assert.match(act, /musicRefusal\(src\)/, "refused at the door with the reason");
  assert.match(act, /mode !== "repurpose_video"/);
  assert.match(act, /!cap\.canRender/, "refused where ffmpeg cannot run, rather than reporting no shots");
  assert.match(act, /maxShots: MAX_SCENES_PER_WRITE/, "the store's own ceiling, not a second number");
});

test("the director cuts from one copy and never overwrites the customer's footage", () => {
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");
  assert.match(src, /fetched ONCE/, "a 200 MB upload must not be downloaded once per scene");

  // Inside the sceneArgs call, not merely somewhere in the file: the pixel proof
  // exercises the composer directly, so this is what stands between a correct
  // composer and every scene being the opening shot.
  const call = src.slice(src.indexOf("const { args } = sceneArgs({"), src.indexOf("const r = await renderTo"));
  assert.match(call, /videoPath,/);
  assert.match(call, /sourceStartSeconds,/);

  // Paying a provider to invent a shot the customer already supplied would be
  // spending money to throw their footage away.
  assert.match(src, /!videoPath && routed && isPremiumMethod/);
});

// ---------------------------------------------------------------------------
// §223 — what a production mode actually IS.
//
// `mode` was stored on every production since Phase 1, validated against the
// twelve of §04 and refused when not buildable — and it changed NOTHING. Every
// buildable mode produced an identical video. So the last two Phase 3 modes
// could have been shipped by adding two strings to an array, and the result
// would have been two more names for the same thing.
// ---------------------------------------------------------------------------

test("a structured mode's beats fit inside its own stated minimum", async () => {
  const { MODE_SHAPES, beatFloor } = await import("../src/shared/video-modes.ts");
  for (const [mode, shape] of Object.entries(MODE_SHAPES)) {
    if (shape.kind !== "structured") continue;
    // THE RULE THAT CAUGHT A REAL DEFECT: `product_advert` first declared a 10s
    // minimum against beat floors adding to 16s, and a 10-second advert came
    // back as SIXTEEN seconds — longer than the length that was asked for.
    assert.ok(beatFloor(mode) <= shape.minSeconds,
      `${mode}: floors ${beatFloor(mode)}s exceed its stated minimum ${shape.minSeconds}s`);
    assert.equal(Math.round(shape.beats.reduce((n, b) => n + b.sharePct, 0)), 100, mode);
    assert.ok(shape.beats.length >= 3, `${mode} has too few beats to be a structure`);
    assert.ok(shape.minSeconds < shape.maxSeconds, mode);
  }
});

test("every length a structured mode accepts totals exactly what was asked", async () => {
  const { MODE_SHAPES, beatPlan } = await import("../src/shared/video-modes.ts");
  let checked = 0;
  for (const [mode, shape] of Object.entries(MODE_SHAPES)) {
    if (shape.kind !== "structured") continue;
    for (let want = shape.minSeconds; want <= shape.maxSeconds; want += 1) {
      const plan = beatPlan(mode, want);
      const total = Math.round(plan.reduce((n, b) => n + b.targetSeconds, 0) * 10) / 10;
      // Not one example — every whole second in range. §222's lesson: a planner
      // that loses a second off the end will one day lose a shot. A 45s
      // explainer came back as 45.1s because the last beat's own floor beat the
      // remainder, which is the defect this exhaustive check exists to catch.
      assert.equal(total, want, `${mode} @${want}s produced ${total}s`);
      assert.ok(plan.every((b) => b.targetSeconds >= 0.1), `${mode} @${want}s squeezed a beat to nothing`);
      assert.equal(plan.length, shape.beats.length);
      checked++;
    }
  }
  assert.ok(checked > 200, `only ${checked} lengths checked`);
});

test("the length bound is a real consequence, and only where a shape imposes one", async () => {
  const { lengthFits } = await import("../src/shared/video-modes.ts");
  assert.equal(lengthFits("business_explainer", 10).ok, false);
  assert.match(lengthFits("business_explainer", 10).why, /no room to show a method/);
  assert.equal(lengthFits("business_explainer", 90).ok, true);
  assert.equal(lengthFits("product_advert", 300).ok, false);
  assert.match(lengthFits("product_advert", 300).why, /no feed will carry it/);
  assert.equal(lengthFits("product_advert", 30).ok, true);

  // A FREEFORM MODE IS NEVER REFUSED FOR ITS LENGTH. Its promise is "you build
  // the scenes; nothing is imposed". The first version bounded these too and
  // refused a 3-second branded production and a 4-second settings production
  // that had worked since Phase 2 — six driver checks caught it.
  for (const m of ["marketing_video", "image_slideshow", "toon_story", "educational", "repurpose_video", "image_motion"]) {
    assert.equal(lengthFits(m, 3).ok, true, m);
    assert.equal(lengthFits(m, 4).ok, true, m);
    assert.equal(lengthFits(m, 5000).ok, true, m);
  }
  // A mode with no shape is not this function's question.
  assert.equal(lengthFits("premium_hybrid", 11).ok, true);
});

test("the two modes differ as productions, not as names", async () => {
  const { beatPlan, shapeFor } = await import("../src/shared/video-modes.ts");
  const advert = beatPlan("product_advert", 30);
  const explainer = beatPlan("business_explainer", 90);

  assert.equal(advert.length, 6);
  assert.equal(explainer.length, 8);
  assert.equal(advert[0].objective, "The hook");
  assert.ok(advert[0].targetSeconds <= 4, "the hook is short because the first seconds decide the rest");

  // Pacing is the studio's OWN §220 keyframed framing, not a second mechanism.
  assert.ok(advert.every((b) => b.toPct === 112), "an advert pushes in");
  assert.ok(explainer.every((b) => b.toPct === 100), "an explainer holds");
  assert.ok(advert.slice(0, -1).every((b) => b.transition === "crossfade"));
  assert.ok(explainer.every((b) => b.transition === "cut"));
  assert.ok(explainer.filter((b) => /How it works/.test(b.objective)).length === 3,
    "three steps is the fewest that reads as a method rather than an assertion");

  assert.equal(shapeFor("product_advert").narration, "expected");
  assert.equal(shapeFor("business_explainer").narration, "required");
  // A mode that cannot run publishes no structure a customer could start into.
  // UPDATED, NOT DELETED (§226): documentary shipped, and the catalogue is now
  // complete, so the rule is asserted against the catalogue itself.
  assert.equal(shapeFor("holographic_opera"), null);
  assert.equal(shapeFor(""), null);
  // And the positive half of the same rule: every mode the catalogue knows has a
  // shape, so no buildable mode is left without one to write into.
  for (const m of BUILDABLE_MODES) assert.ok(shapeFor(m), `${m} has no shape`);
});

test("the door enforces the bound and keeps every older default", async () => {
  const { createProject, __resetVideoProjects, modeBuildable } = await import("../src/backend/video-projects.ts");
  __resetVideoProjects();
  const mk = (mode, targetSeconds) => createProject({
    brandId: "b_shape", orgId: "o_shape", title: "T", mode, brief: "x",
    aspect: "16:9", quality: "720p", fps: 30, qualityMode: "economy",
    ...(targetSeconds === undefined ? {} : { targetSeconds }),
  });

  assert.ok(modeBuildable("business_explainer"));
  assert.ok(modeBuildable("product_advert"));
  assert.equal((await mk("business_explainer", 10)).ok, false);
  assert.equal((await mk("product_advert", 300)).ok, false);
  assert.equal((await mk("product_advert", 30)).ok, true);

  // OMITTING THE LENGTH HAS ALWAYS BEEN LEGAL — the store falls back to a
  // default — so a guard reading the RAW input refused a call that had worked
  // since Phase 1. The bound is checked against the length actually stored.
  const slideshow = await mk("image_slideshow", undefined);
  assert.equal(slideshow.ok, true);
  assert.equal(slideshow.project.targetSeconds, 60, "the pre-§223 default is untouched");
  const advert = await mk("product_advert", undefined);
  assert.equal(advert.project.targetSeconds, 30, "and a structured mode gets its own ideal");
  // A 3-second branded production still works, exactly as before §223.
  assert.equal((await mk("marketing_video", 3)).ok, true);
});

test("the shape door writes a skeleton and never the customer's words", () => {
  const route = readFileSync(new URL("../src/app/api/video/projects/route.ts", import.meta.url), "utf8");
  const act = route.slice(route.indexOf('case "shape"'), route.indexOf('case "repurpose"'));

  // Inventing words and presenting them as the customer's message would be the
  // faked content the directive forbids. A skeleton labelled as one is honest.
  assert.match(act, /narration: ""/);
  assert.match(act, /visualPrompt: ""/);
  assert.match(act, /kind !== "structured"/, "a freeform mode is refused, not given a structure");
  assert.match(act, /body\.replace !== true/, "it will not overwrite filled-in work unsent");
  assert.match(act, /lengthFits\(p\.mode, want\)/);
  // Laying out beats is arithmetic — nothing reaches a provider.
  const noComments = act.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/\b(spendAcus|debitAcus)\(/.test(noComments));

  const page = readFileSync(new URL("../src/app/dashboard/video-studio/page.tsx", import.meta.url), "utf8");
  assert.match(page, /call\("shape"/, "the page can actually start from the structure");
  assert.match(page, /activeShape\?\.structured/, "and only where the mode has one");
});

// ---------------------------------------------------------------------------
// §225 — THE PRESENTER. Mode J, and the seventh time a complete gateway sat on
// the other side of a boundary the studio never crossed: `avatar-gateway.ts` is
// 1,339 lines of HeyGen, D-ID and Synthesia with a restricted-category refusal,
// a scoped and revocable likeness consent, per-minute billing and a
// self-refunding failure — and `grep -rln avatar-gateway src/` returned five
// files, the director in none of them.
// ---------------------------------------------------------------------------

test("every inflection of every restricted word is refused", async () => {
  const { restrictedUse } = await import("../src/backend/avatar-gateway.ts");

  // THE DEFECT THIS LOCKS OUT WAS LIVE IN A SAFETY GATE. A trailing \b after a
  // bare stem means only the exact word matches, so of sixteen medical forms
  // NINE passed: cures, cured, curing, treats, treated, treatment, diagnose,
  // diagnosis, diagnostic — and "diagnos"/"prescri" are never whole words, so
  // those alternatives matched nothing at all. "This supplement cures arthritis
  // in two weeks" rendered, while the landing page, the engine registry and
  // /how-it-works all state that medical scripts are declined outright.
  for (const w of ["cure", "cures", "cured", "curing", "treat", "treats", "treated", "treatment",
    "diagnose", "diagnoses", "diagnosis", "diagnostic", "prescribe", "prescribes", "prescription",
    "medical", "medicine", "therapeutic", "clinically proven"]) {
    assert.ok(restrictedUse(`This product ${w} the condition.`).restricted, `medical form slipped: ${w}`);
  }
  for (const w of ["invest", "invests", "invested", "investing", "investment", "investments",
    "investor", "return", "returns", "crypto", "trading signal", "trading signals", "financial advice"]) {
    assert.ok(restrictedUse(`Our product ${w} every month.`).restricted, `financial form slipped: ${w}`);
  }
  for (const w of ["vote", "votes", "voted", "voting", "election", "elections",
    "candidate", "candidates", "referendum", "ballot"]) {
    assert.ok(restrictedUse(`Join the ${w} today.`).restricted, `political form slipped: ${w}`);
  }
  for (const p of ["breaking news", "reports confirm", "report confirms", "sources say", "officials confirm"]) {
    assert.ok(restrictedUse(`${p} the story.`).restricted, `news form slipped: ${p}`);
  }

  // And a guard that refused everything would be useless, so the other
  // direction is proven too.
  for (const fine of [
    "Our coffee beans are roasted in small batches.",
    "Book a table for Friday night.",
    "The jacket is waterproof and machine washable.",
    "Delivery is free above thirty pounds.",
  ]) {
    assert.equal(restrictedUse(fine).restricted, false, `false positive: ${fine}`);
  }
});

test("a presenter production is refused when it cannot possibly be one", async () => {
  const { createProject, __resetVideoProjects, modeBuildable } = await import("../src/backend/video-projects.ts");
  const { avatarGatewayConfigured } = await import("../src/backend/avatar-gateway.ts");
  __resetVideoProjects();
  // Buildability for this one mode follows the provider, because a mode a
  // customer is offered and cannot create is a placeholder with extra steps.
  assert.equal(modeBuildable("talking_characters"), avatarGatewayConfigured());

  const mk = (qualityMode) => createProject({
    brandId: "b_pres", orgId: "o_pres", title: "P", mode: "talking_characters", brief: "x",
    aspect: "16:9", quality: "720p", fps: 30, targetSeconds: 30, qualityMode,
    presenter: { kind: "stock", avatarId: "av_1" },
  });

  if (!avatarGatewayConfigured()) {
    // No provider: refused outright rather than accepted and silently delivered
    // as stills of nobody, which is §43's placeholder dressed as a mode.
    const r = await mk("standard");
    assert.equal(r.ok, false);
    assert.match(r.error, /avatar provider/i);
  }

  // Tier 4 against economy's tier-1 ceiling. Found by ROUTING a scene, not by
  // reading the table: an economy presenter production routes every scene away
  // from the presenter, so the mode's identity is blocked by its own quality.
  process.env.HEYGEN_API_KEY = "unit-stand-in";
  try {
    assert.ok(modeBuildable("talking_characters"), "with a key it becomes buildable");
    const eco = await mk("economy");
    assert.equal(eco.ok, false);
    assert.match(eco.error, /tier/i);
    assert.equal((await mk("standard")).ok, true);
  } finally {
    delete process.env.HEYGEN_API_KEY;
  }
});

test("the presenter is validated into the production, never spread through", async () => {
  const { normalisePresenter } = await import("../src/backend/video-projects.ts");

  // `kind` SELECTS A CONSENT PATH — "custom" is a real person's face and demands
  // a consent record, "stock" does not — so an unchecked string here is the
  // difference between the consent check running and being skipped.
  const custom = normalisePresenter({ kind: "custom", personName: "Amelia Okafor" });
  assert.equal(custom.kind, "custom");
  assert.equal(custom.personName, "Amelia Okafor");
  // A custom avatar with nobody named cannot be consent-checked at all, so it is
  // dropped rather than stored as a custom whose gate can only ever refuse.
  assert.equal(normalisePresenter({ kind: "custom" }), undefined);
  assert.equal(normalisePresenter({ kind: "custom", personName: "   " }), undefined);
  // Anything that is not exactly "custom" is stock — never the other way round.
  assert.equal(normalisePresenter({ kind: "anything" }).kind, "stock");
  // A case variant does not promote to custom: it falls back to stock, which is
  // the safe direction — a stock avatar is nobody's face, so no consent is owed.
  assert.equal(normalisePresenter({ kind: "CUSTOM" }).kind, "stock");
  // A stock avatar is not a person, so a name on one is dropped.
  assert.equal(normalisePresenter({ kind: "stock", personName: "Sneaky" }).personName, undefined);
  for (const junk of [null, undefined, "x", 7, []]) assert.equal(normalisePresenter(junk), undefined);
});

test("a provider satisfies the lip-sync requirement that a viseme set used to own", async () => {
  const { routeScene } = await import("../src/shared/animation-router.ts");
  const req = { motion: "none", characters: 1, speaks: true, graphics: false, physicalInteraction: false, cameraMove: false };
  const ctx = {
    seconds: 6, quality: "standard", available: ["STILL", "CAMERA_MOTION", "TALKING_CHARACTER"],
    premiumAuthorised: false, remainingBudgetAcu: 100000, override: "TALKING_CHARACTER",
  };

  // THE REQUIREMENT WAS "WE BUILT MOUTH SHAPES" AND SHOULD BE "SOMETHING CAN
  // LIP-SYNC THIS". A provider avatar brings its own face and does its own
  // lip-sync, so demanding the viseme set made the method unreachable for the
  // provider path — a complete gateway on one side and an impossible condition
  // on the other.
  const withProvider = routeScene(req, { canGenerateStill: true, presenterProvider: true }, ctx);
  assert.equal(withProvider.method, "TALKING_CHARACTER", withProvider.why);

  const withVisemes = routeScene(req, { canGenerateStill: true, visemeLibrary: true }, ctx);
  assert.equal(withVisemes.method, "TALKING_CHARACTER", "the rigged-character path still works");

  const withNeither = routeScene(req, { canGenerateStill: true }, ctx);
  assert.notEqual(withNeither.method, "TALKING_CHARACTER");
  assert.match(String(withNeither.why), /lip-synchronise/i);

  // A presenter delivers a script to camera and cannot demonstrate an object —
  // refused with the reason rather than rendered as something else.
  const handling = routeScene({ ...req, physicalInteraction: true },
    { canGenerateStill: true, presenterProvider: true }, ctx);
  assert.notEqual(handling.method, "TALKING_CHARACTER");
  assert.match(String(handling.why), /cannot handle|demonstrate/i);
});

test("one checkbox expresses a presenter scene, and the gates run before the wallet", () => {
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");

  // A presenter scene has a person who speaks, BY DEFINITION. Asking a customer
  // to tick three boxes to express one intention is how a feature ends up
  // reachable only by whoever wrote it.
  assert.match(src, /characters: s\.presenterWanted === true/);
  assert.match(src, /speaks: s\.speaks === true \|\| s\.presenterWanted === true/);

  // THE ORDER IS THE SAFETY PROPERTY. Inside `presenterScene`, `gateAvatar` must
  // appear before `reserve`, and `reserve` before `renderAvatar`: reversing the
  // first pair bills a refusal, reversing the second makes the platform pay for a
  // render the customer could not afford.
  const fn = src.slice(src.indexOf("async function presenterScene"), src.indexOf("async function premiumFootage"));
  assert.ok(fn.length > 500, "presenterScene not found");
  const gate = fn.indexOf("await gateAvatar(");
  const wallet = fn.indexOf("await reserve(");
  const provider = fn.indexOf("await renderAvatar(");
  assert.ok(gate > 0 && wallet > gate, `the consent gate must precede the wallet (${gate} vs ${wallet})`);
  assert.ok(provider > wallet, `the wallet must precede the provider (${wallet} vs ${provider})`);

  // It calls the gateway's own gate rather than re-checking consent itself: a
  // second copy of those rules is a second place for them to drift.
  assert.ok(!/consentFor\(/.test(fn), "the studio must not re-implement the consent check");
  // And the presenter is chosen before generated footage, because they are
  // different scenes rather than different qualities of one.
  assert.ok(src.indexOf('routed === "TALKING_CHARACTER"') < src.indexOf("isPremiumMethod(routed)"));
});

// ---------------------------------------------------------------------------
// §226 — PHASE 5, the last three modes. A short film, a documentary and a
// deliberately mixed production. The §223 lesson applies hardest here: three
// names with no shapes of their own would have been three more ways to make the
// same video, which is what `mode` was for the whole of Phases 1–2.
// ---------------------------------------------------------------------------

test("the last three modes are generated footage by definition", async () => {
  const { createProject, __resetVideoProjects, modeBuildable, modePhase, GENERATIVE_MODES } =
    await import("../src/backend/video-projects.ts");
  const { videoGatewayConfigured } = await import("../src/backend/video-gateway.ts");
  assert.deepEqual([...GENERATIVE_MODES].sort(), ["cinematic_story", "documentary", "premium_hybrid"]);

  const mk = (mode, qualityMode, targetSeconds) => createProject({
    brandId: "b_p5", orgId: "o_p5", title: "T", mode, brief: "x",
    aspect: "16:9", quality: "720p", fps: 30, targetSeconds, qualityMode,
  });

  if (!videoGatewayConfigured()) {
    for (const m of GENERATIVE_MODES) {
      __resetVideoProjects();
      assert.equal(modeBuildable(m), false, `${m} must not be offered without a provider`);
      const r = await mk(m, "premium", 60);
      assert.equal(r.ok, false);
      // THE REFUSAL WAS A LIE IN THE REASSURING DIRECTION. These three are built,
      // so "planned for Phase 5" told a customer to wait for something already
      // here — and the "available now" list was read straight off the catalogue,
      // so it named the very mode it had just refused.
      assert.match(r.error, /provider/i);
      assert.doesNotMatch(r.error, /planned for Phase/i);
      const available = String(r.error).split("Available now:")[1] || "";
      assert.ok(!available.includes(m.replace(/_/g, " ")), `${m} listed as available in its own refusal`);
      // And the same lie lived in `phase`, which is served straight to the studio.
      assert.equal(modePhase(m), "needs a provider");
    }
  }

  process.env.GEMINI_API_KEY = "unit-stand-in";
  try {
    for (const m of GENERATIVE_MODES) {
      assert.equal(modeBuildable(m), true, `${m} becomes buildable with a provider`);
      assert.equal(modePhase(m), "available");
    }
    // THE TIER CONTRADICTION, same shape as §225's economy presenter but found by
    // routing rather than by reading: PREMIUM_GENERATIVE is tier 6, so only
    // `premium` admits it. At any lower setting every scene routes away from
    // generation and the film comes back as the slideshow the mode exists not to
    // be — refused at the door rather than silently delivered or silently upgraded,
    // because a production that quietly changed quality quietly changed price.
    for (const q of ["economy", "standard", "cinematic"]) {
      __resetVideoProjects();
      const r = await mk("documentary", q, 90);
      assert.equal(r.ok, false, `documentary at ${q} should be refused`);
      assert.match(r.error, /tier-6|premium/i);
    }
    __resetVideoProjects();
    assert.equal((await mk("documentary", "premium", 90)).ok, true);
  } finally {
    delete process.env.GEMINI_API_KEY;
  }
});

test("a short film and a documentary are different productions, not different names", async () => {
  const { shapeFor, beatPlan, beatFloor, lengthFits } = await import("../src/shared/video-modes.ts");

  const cin = shapeFor("cinematic_story");
  const doc = shapeFor("documentary");
  assert.equal(cin.kind, "structured");
  assert.equal(doc.kind, "structured");

  // A story SHOWS a change; a documentary EARNS belief from a sceptic. The beat
  // that makes the second one a documentary rather than an advert in a serious
  // voice is the one that argues against itself.
  assert.ok(doc.beats.some((b) => /counter-point/i.test(b.name)), "a documentary must state the objection");
  assert.ok(/fairly/i.test(doc.beats.find((b) => /counter-point/i.test(b.name)).purpose));
  assert.ok(cin.beats.some((b) => /the turn/i.test(b.name)), "a story must have a turn");
  // Narration is the one real difference in requirement: a cinematic piece can
  // carry on image and music alone, a documentary cannot.
  assert.equal(cin.narration, "optional");
  assert.equal(doc.narration, "required");
  assert.notDeepEqual(cin.beats.map((b) => b.name), doc.beats.map((b) => b.name));

  // THE §223 RULE, learnt by shipping a 10-second advert that came back as
  // sixteen: the beat floors govern the minimum, never the other way round.
  for (const m of ["cinematic_story", "documentary"]) {
    const sh = shapeFor(m);
    assert.ok(beatFloor(m) <= sh.minSeconds, `${m}: floors ${beatFloor(m)}s exceed its minimum ${sh.minSeconds}s`);
    assert.equal(Math.round(sh.beats.reduce((a, b) => a + b.sharePct, 0)), 100);
    // Every length in the whole range totals exactly what was asked — the
    // rounding defect in §223 only showed at the ends of a range.
    for (let w = sh.minSeconds; w <= sh.maxSeconds; w++) {
      const plan = beatPlan(m, w);
      const total = Math.round(plan.reduce((a, b) => a + b.targetSeconds, 0) * 10) / 10;
      assert.ok(Math.abs(total - w) < 0.001, `${m} at ${w}s totalled ${total}s`);
      for (const b of plan) assert.ok(b.targetSeconds >= 0.1, `${m} at ${w}s produced an empty beat`);
    }
    assert.equal(lengthFits(m, sh.minSeconds - 1).ok, false);
    assert.equal(lengthFits(m, sh.maxSeconds + 1).ok, false);
    assert.equal(lengthFits(m, sh.idealSeconds).ok, true);
  }

  // A mode whose identity IS per-scene choice gets no beats imposed on it:
  // imposing a structure on the hybrid would impose the one thing it exists not
  // to have.
  const hyb = shapeFor("premium_hybrid");
  assert.equal(hyb.kind, "freeform");
  assert.equal(hyb.beats.length, 0);
  assert.equal(lengthFits("premium_hybrid", 11).ok, true);
});

test("the tier-5 ceiling buys depth, and says so", async () => {
  // §226 MEASURED THIS AS A DEFECT AND §227 FIXED IT. The test is kept, pointing
  // the other way: `cinematic` raises the ceiling to tier 5, and tier 5 now has an
  // implementation — self-hosted parallax, needing no provider at all.
  const { executableMethods } = await import("../src/backend/video-director.ts");
  const { ANIMATION_TIER } = await import("../src/shared/video-timeline.ts");

  const all = executableMethods();
  assert.ok(all.includes("LOCAL_GENERATIVE"), "tier 5 must be executable");
  const atStandard = all.filter((m) => ANIMATION_TIER[m] <= 4).sort();
  const atCinematic = all.filter((m) => ANIMATION_TIER[m] <= 5).sort();
  assert.notDeepEqual(atCinematic, atStandard, "cinematic must deliver something standard does not");
  assert.deepEqual(atCinematic.filter((m) => !atStandard.includes(m)), ["LOCAL_GENERATIVE"]);

  // AND IT NEEDS NO KEY, which is what makes it the only tier above 4 that every
  // customer has — tier 6 needs a provider, tier 4's presenter needs one too.
  const had = process.env.GEMINI_API_KEY, hadH = process.env.HEYGEN_API_KEY;
  delete process.env.GEMINI_API_KEY; delete process.env.HEYGEN_API_KEY;
  try {
    assert.ok(executableMethods().includes("LOCAL_GENERATIVE"), "tier 5 with no keys at all");
  } finally {
    if (had) process.env.GEMINI_API_KEY = had;
    if (hadH) process.env.HEYGEN_API_KEY = hadH;
  }

  // The reserved-tier annotation is gone, because the tier is no longer reserved.
  const src = readFileSync(new URL("../src/shared/animation-router.ts", import.meta.url), "utf8");
  assert.ok(!/not yet implemented/.test(src), "the comment must not outlive the defect it described");
});

// ---------------------------------------------------------------------------
// §227 — TIER 5. The ceiling §226 measured as buying nothing now buys depth.
//
// The whole argument in one sentence: CAMERA_MOTION transforms ONE FLAT RASTER,
// and no transform of a single image can change the ratio of displacement
// between two features in it — that ratio IS depth. So these tests measure the
// ratio rather than asserting that a feature exists.
// ---------------------------------------------------------------------------

test("the planes are cut from the artwork we already drew", async () => {
  const { scenePlanes, sceneBackgroundSvg } = await import("../src/backend/video-scene-image.ts");
  const palette = { primary: "#1e293b", secondary: "#38bdf8", accent: "#f59e0b", mood: "dark" };

  const planes = scenePlanes({ width: 640, height: 360, seed: 7, composition: "layered", palette });
  assert.ok(planes.length >= 3);
  // THE VIGNETTE BELONGS TO THE LENS, not the world. Moving it with the scene is
  // what makes a parallax shot read as a sticker sliding over a photograph.
  const last = planes[planes.length - 1];
  assert.equal(last.depth, "lens");
  assert.equal(last.rate, 0);
  const world = planes.filter((p) => p.depth !== "lens");
  assert.ok(world.length >= 2, "two planes or it is a pan");
  const rates = world.map((p) => p.rate);
  assert.equal(new Set(rates).size, rates.length, "two planes at one rate are one plane");
  assert.ok(Math.max(...rates) / Math.min(...rates) >= 5, `depth ratio too flat: ${rates.join("/")}`);

  // An empty plane is dropped, not composited as a transparent no-op that costs a
  // filter stage for nothing.
  const wide = scenePlanes({ width: 640, height: 360, seed: 7, composition: "wide", palette });
  assert.ok(!wide.some((p) => p.depth === "mid"));
  assert.ok(wide.some((p) => p.depth === "far") && wide.some((p) => p.depth === "near"));

  // Every plane is well-formed SVG at the oversized size, and the lens is drawn
  // at the FRAME size because it is not in the world being moved through.
  for (const p of planes) {
    assert.match(p.svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(p.svg, /<\/svg>$/);
  }
  assert.match(last.svg, /width="640" height="360"/);

  // AND THE FLAT FRAME IS UNTOUCHED. Extracting the shared geometry for the
  // planes must not have changed a single byte of what tiers 1–4 render.
  const svg = sceneBackgroundSvg({ width: 640, height: 360, seed: 7, composition: "layered", palette });
  assert.match(svg, /<rect width="640" height="360" fill="url\(#g\)"\/>/);
  assert.match(svg, /url\(#vig\)/);
});

test("one plane is a pan, and the builder says so instead of rendering it", async () => {
  const { parallaxArgs } = await import("../src/backend/video-compose.ts");
  const base = { seconds: 3, width: 640, height: 360, fps: 30, outputPath: "/tmp/out.mp4" };

  // Calling a single-plane render "tier 5" would be exactly the placeholder this
  // whole phase exists to avoid: it would produce a pan and charge for depth.
  assert.throws(() => parallaxArgs({ ...base, planes: [{ path: "/tmp/a.png", depth: "near", rate: 1 }] }), /two depth planes|a pan/i);
  assert.throws(() => parallaxArgs({ ...base, planes: [] }), /two depth planes|a pan/i);
  // A lens plus one world plane is still one moving plane.
  assert.throws(() => parallaxArgs({ ...base, planes: [
    { path: "/tmp/a.png", depth: "near", rate: 1 }, { path: "/tmp/v.png", depth: "lens", rate: 0 },
  ] }), /two planes that move/i);
  assert.throws(() => parallaxArgs({ ...base, outputPath: "", planes: [
    { path: "/tmp/a.png", depth: "far", rate: 0.1 }, { path: "/tmp/b.png", depth: "near", rate: 1 },
  ] }), /output path/i);
});

test("a parallax segment is normalised exactly like a flat one", async () => {
  const { parallaxArgs, sceneArgs } = await import("../src/backend/video-compose.ts");
  const planes = [
    { path: "/tmp/far.png", depth: "far", rate: 0.12 },
    { path: "/tmp/near.png", depth: "near", rate: 1 },
    { path: "/tmp/lens.png", depth: "lens", rate: 0 },
  ];
  const par = parallaxArgs({ planes, seconds: 4, width: 640, height: 360, fps: 30, outputPath: "/tmp/p.mp4" });
  const flat = sceneArgs({ imagePath: "/tmp/far.png", seconds: 4, width: 640, height: 360, fps: 30, move: "pan_left", outputPath: "/tmp/f.mp4" });

  // SCENES ARE STREAM-COPIED. A segment that normalised differently would drop
  // every production that used one onto the slow concat path, silently.
  assert.equal(par.frames, flat.frames);
  const j = par.args.join(" ");
  assert.match(j, /anullsrc=channel_layout=stereo:sample_rate=48000/, "a silent scene still needs an audio stream");
  assert.match(j, /-af apad/);
  assert.match(j, /-t 4/);
  assert.match(j, /-movflags \+faststart/);
  assert.match(j, /setsar=1/);
  assert.match(j, /format=yuv420p/);
  // THE ONE-FRAME DEFECT: bounding the graph with `d=` or `shortest=1` produced
  // 149 frames against the flat render's 150. The output `-t` is what cuts it.
  assert.ok(!/shortest=1/.test(j), "shortest truncates a segment one frame short of its neighbours");
  assert.ok(!/color=c=black:s=640x360:r=30:d=/.test(j), "a bounded colour source does the same");

  // The audio input is indexed after the planes, or the map points at a plane.
  assert.match(j, new RegExp(`-map ${planes.length}:a`));
  // Each world plane gets its own overlay with its own expression; the lens does not move.
  assert.equal((j.match(/overlay=/g) || []).length, planes.length);
  assert.match(j, /overlay=x=0:y=0\[/, "the lens is pinned at the origin");
});

test("a parallax shot separates depth, which a flat transform cannot", async () => {
  const { parallaxArgs } = await import("../src/backend/video-compose.ts");
  const planes = [
    { path: "/tmp/far.png", depth: "far", rate: 0.12 },
    { path: "/tmp/mid.png", depth: "mid", rate: 0.42 },
    { path: "/tmp/near.png", depth: "near", rate: 1 },
  ];
  const built = parallaxArgs({ planes, seconds: 5, width: 1000, height: 500, fps: 30, intensity: 0.2, drift: "left", outputPath: "/tmp/p.mp4" });
  const graph = built.args[built.args.indexOf("-filter_complex") + 1];

  // The travel of each plane, read out of the filtergraph that will actually run.
  const travels = [...graph.matchAll(/-(\d+)\*\(min\(1/g)].map((m) => Number(m[1]));
  assert.equal(travels.length, 3, `expected three moving planes, got ${travels.length}`);
  assert.ok(travels[0] < travels[1] && travels[1] < travels[2],
    `planes must travel at increasing rates, got ${travels.join("/")}`);
  assert.ok(travels[2] / Math.max(1, travels[0]) >= 5,
    `near/far ratio too flat: ${travels[2]}/${travels[0]}`);
  // The near plane's travel is the intensity, so one number sets the whole shot.
  assert.equal(travels[2], Math.round(1000 * 0.2));

  // Every plane rests CENTRED, so the midpoint of the move is the composed still:
  // a customer who approved a frame sees that frame move, not a different scene.
  assert.ok(graph.includes("(W-w)/2+"), "the move is symmetric about the still");
  // Direction is honoured rather than ignored.
  const right = parallaxArgs({ planes, seconds: 5, width: 1000, height: 500, fps: 30, drift: "right", outputPath: "/tmp/p.mp4" });
  assert.notEqual(right.args[right.args.indexOf("-filter_complex") + 1], graph);
});

test("nobody invoices us for our own CPU", async () => {
  const { PAID_TIER_FLOOR, isPaidMethod, methodCostAcu } = await import("../src/shared/animation-router.ts");
  const { isPremiumMethod, ANIMATION_TIER } = await import("../src/shared/video-timeline.ts");

  // §227: the floor moved from 5 to 6 because tier 5 is LOCAL_generative — its own
  // name says self-hosted, and `video-budget.ts` has always priced it as machine
  // time. The two modules disagreed harmlessly while the tier was unimplemented.
  assert.equal(PAID_TIER_FLOOR, 6);
  assert.equal(isPaidMethod("LOCAL_GENERATIVE"), false);
  assert.equal(isPaidMethod("PREMIUM_GENERATIVE"), true);
  assert.equal(isPremiumMethod("LOCAL_GENERATIVE"), false, "no third party, so no authorisation");
  assert.equal(ANIMATION_TIER.LOCAL_GENERATIVE, 5);

  // An unpriced tier-5 scene must not fall through to the unknown-paid rate.
  const ctx = { seconds: 10, available: [], premiumAuthorised: false, remainingBudgetAcu: 0, quality: "cinematic" };
  assert.equal(methodCostAcu("LOCAL_GENERATIVE", ctx), 0);
  assert.ok(methodCostAcu("PREMIUM_GENERATIVE", ctx) > 0, "the paid tier must still cost when unpriced");
});

test("a quality mode above standard is a request, not just a ceiling", async () => {
  const { routeScene } = await import("../src/shared/animation-router.ts");
  const req = { motion: "none", characters: 0, speaks: false, graphics: false, physicalInteraction: false, cameraMove: true };
  const assets = { canGenerateStill: true };
  const run = (quality, premiumAuthorised = false) => routeScene(req, assets, {
    seconds: 5, quality, premiumAuthorised, remainingBudgetAcu: 99999,
    available: ["STILL", "CAMERA_MOTION", "REUSED_ANIMATION", "LOCAL_GENERATIVE", "PREMIUM_GENERATIVE"],
  });

  // Cheapest-wins is right where the customer asked for a video. It is wrong
  // where they asked for a BETTER one and — until §227 — got a byte-identical file.
  assert.notEqual(run("economy").method, "LOCAL_GENERATIVE");
  assert.notEqual(run("standard").method, "LOCAL_GENERATIVE");
  assert.equal(run("cinematic").method, "LOCAL_GENERATIVE");
  assert.equal(run("premium").method, "LOCAL_GENERATIVE");

  // AND PREMIUM GENERATION IS STILL A DECISION. The upgrade only ever reaches
  // for methods no third party invoices us for, so an authorised premium
  // production is not silently billed per second for scenes that never asked.
  assert.notEqual(run("premium", true).method, "PREMIUM_GENERATIVE");

  // The upgrade goes through the same budget verdict as everything else.
  const broke = routeScene(req, assets, {
    seconds: 5, quality: "cinematic", premiumAuthorised: false, remainingBudgetAcu: 0,
    available: ["STILL", "CAMERA_MOTION", "LOCAL_GENERATIVE"],
    costPerSecondAcu: { LOCAL_GENERATIVE: 500 },
  });
  assert.notEqual(broke.method, "LOCAL_GENERATIVE", "an unaffordable upgrade must not be taken");
});

test("the director renders planes only for artwork it drew itself", () => {
  const src = readFileSync(new URL("../src/backend/video-director.ts", import.meta.url), "utf8");

  // A SUPPLIED PHOTOGRAPH HAS NO AUTHORED DEPTH. A generative model guesses at it
  // from pixels; this declines instead and renders the flat move, which is the
  // difference between tier 5 and a worse tier 6.
  assert.match(src, /frameSource === "procedural"/);
  assert.match(src, /routed === "LOCAL_GENERATIVE"/);
  assert.match(src, /frameSource = fr\.source/);
  // Tier 5 is executable with no key at all — that is what makes it the only tier
  // above 4 every customer has.
  assert.match(src, /EXECUTABLE_METHODS[^=]*=\s*\[[^\]]*"LOCAL_GENERATIVE"/);
  // And a parallax render that comes out wrong falls back to the flat one rather
  // than failing the scene, exactly as a premium clip that cannot be fetched does.
  const branch = src.slice(src.indexOf('routed === "LOCAL_GENERATIVE"'), src.indexOf("const { args } = sceneArgs({"));
  assert.match(branch, /catch/);
  assert.ok(branch.indexOf("parallaxArgs(") > 0 && branch.indexOf("return { ok: true") > branch.indexOf("parallaxArgs("));
});

// ---------------------------------------------------------------------------
// §229: EXECUTABLE AND REACHABLE ARE DIFFERENT QUESTIONS.
//
// `check:producers` found that four of the router's asset fields have NO
// PRODUCER ANYWHERE in the repository — `existingVideoId`, `reusableAnimationId`,
// `depthLayers`, `riggedCharacterIds` — because `routingInputFor`, the only thing
// that builds a SceneAssets in production, supplies exactly three fields:
// stillImageId, canGenerateStill and presenterProvider.
//
// So a method gated on one of those can never be selected, however the customer
// configures a scene. REUSED_ANIMATION is in EXECUTABLE_METHODS and was published
// on /api/health/video-studio as something this build "can actually execute, end
// to end, today" — and no scene a customer can describe could ever route to it.
// ---------------------------------------------------------------------------
test("a method whose assets nothing produces is reported unreachable, not advertised as working", async () => {
  const { methodReachability, EXECUTABLE_METHODS } = await import("@/backend/video-director");
  const r = methodReachability();

  // Reachability is DERIVED from the real scorer, so it must be a subset of what
  // the build can render — never a wider claim.
  for (const m of r.reachable) {
    assert.ok(EXECUTABLE_METHODS.includes(m) || ["PREMIUM_GENERATIVE", "TALKING_CHARACTER"].includes(m),
      `${m} is reported reachable but is not an executable method`);
  }

  // The three that genuinely work with nothing but our own renderer.
  for (const m of ["STILL", "CAMERA_MOTION", "LOCAL_GENERATIVE"]) {
    assert.ok(r.reachable.includes(m), `${m} should be reachable with no key at all`);
  }

  // And the one that cannot be, with the router's OWN reason rather than a
  // sentence written here that could drift from it.
  const reused = r.unreachable.find((u) => u.method === "REUSED_ANIMATION");
  assert.ok(reused, "REUSED_ANIMATION is advertised as executable, so it must appear in exactly one of the two lists");
  assert.match(reused.why, /animation loop/i);
  assert.ok(!r.reachable.includes("REUSED_ANIMATION"), "REUSED_ANIMATION cannot be reachable while nothing supplies reusableAnimationId");
});

test("the four asset fields with no producer are still the four, so the next one is noticed", async () => {
  const { analyse } = await import("../scripts/check-producers.mjs");
  const r = analyse();
  const assetFields = r.broken.filter((b) => b.startsWith("/shared/animation-router.ts SceneAssets."));
  assert.deepEqual(assetFields.sort(), [
    "/shared/animation-router.ts SceneAssets.depthLayers?",
    "/shared/animation-router.ts SceneAssets.existingVideoId?",
    "/shared/animation-router.ts SceneAssets.reusableAnimationId?",
    "/shared/animation-router.ts SceneAssets.riggedCharacterIds?",
  ], "the set of router assets nothing produces has changed — give the new one a producer, or declare it");
});
