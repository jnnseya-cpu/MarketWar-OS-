// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// THE PRODUCTION — the thing this platform did not have.
//
// Before this file, every video MarketWar made was a one-shot: a prompt went to
// a model, or a job went to the render queue, and what came back was a file. No
// production existed between the brief and the file, so there was nothing to
// restart, nothing to version, nothing to re-cost, and no way to change scene
// seven without starting again. §06 asks for a pipeline where "every stage
// produces a persisted, versioned output" and "every stage must be restartable
// without regenerating previously completed assets". That requires an entity,
// and this is it.
//
// WHY A SCENE IS ITS OWN DOCUMENT.
// The obvious model is a project document with the storyboard inside it. It is
// also wrong, and the reason is §14: "Changing one scene must not rerender every
// unaffected scene. Changing a caption must not regenerate an image." With the
// storyboard inline, every scene edit rewrites the whole storyboard, every write
// races every other write, and "regenerate scene 7" is a read-modify-write of
// all 400 scenes. One document per scene makes the correct behaviour the DEFAULT
// rather than something the caller has to be careful about — and it removes the
// 1 MB document ceiling, which a 60-minute production would otherwise hit.
//
// WHAT IS DELIBERATELY NOT HERE:
//   • No second ledger. Money lives in `wallet.ts`; this file holds the project's
//     BUDGET (what was authorised, what has been reserved) and `video-budget.ts`
//     does the arithmetic. Nothing here debits anything.
//   • No second version system. `asset-versions.ts` already keeps version chains
//     over customer work and already refuses to overwrite; the storyboard and the
//     timeline are recorded through it.
//   • No second tenancy model. Every read takes the brand id and checks it
//     against the stored one. A mismatch returns null — never the document, and
//     never a different error that would confirm the document exists.

import { adminDb, adminConfigured } from "@/backend/firebase-admin";
import {
  type Timeline,
  type StudioAspect,
  type StudioQuality,
  type Fps,
  validateTimeline,
  emptyTimeline,
  frameSize,
} from "@/shared/video-timeline";
import { type AnimationMethod, type Keyframe, normaliseKeyframes } from "@/shared/video-timeline";
import { lengthFits, shapeFor } from "@/shared/video-modes";
import { avatarGatewayConfigured } from "@/backend/avatar-gateway";
import { videoGatewayConfigured } from "@/backend/video-gateway";
import { musicHostAllowed } from "@/shared/video-music";
import { type QualityMode, type MotionDemand } from "@/shared/animation-router";
import { type CameraMove } from "@/backend/video-compose";

const PROJECTS = "video_projects";
const SCENES = "video_scenes";
const TIMELINES = "video_timelines";
const useDb = () => Boolean(adminConfigured && adminDb);

// Zero-config demo must keep working with no Firestore — the same fallback shape
// every other store in this platform uses.
const memProjects = new Map<string, VideoProject>();
const memScenes = new Map<string, VideoScene>();   // `${projectId}:${sceneId}`
const memTimelines = new Map<string, Timeline>();

export function __resetVideoProjects(): void {
  memProjects.clear(); memScenes.clear(); memTimelines.clear();
}

// ------------------------------------------------------------- the state machine
// §20's list, exactly. A production moves through these and nowhere else.
export const PROJECT_STATES = [
  "DRAFT", "PLANNING", "AWAITING_APPROVAL", "QUEUED",
  "GENERATING_ASSETS", "GENERATING_AUDIO", "ANIMATING",
  "RENDERING_SCENES", "ASSEMBLING", "QUALITY_CHECK",
  "COMPLETED", "FAILED", "CANCELLED", "PAUSED",
] as const;
export type ProjectState = typeof PROJECT_STATES[number];

// Which states may follow which. Written out rather than left implicit, because
// an undeclared transition is how a production ends up COMPLETED with no export,
// or QUEUED twice and charged twice.
const TRANSITIONS: Record<ProjectState, ProjectState[]> = {
  DRAFT: ["PLANNING", "CANCELLED"],
  PLANNING: ["AWAITING_APPROVAL", "QUEUED", "FAILED", "CANCELLED"],
  AWAITING_APPROVAL: ["QUEUED", "PLANNING", "CANCELLED"],
  // RENDERING_SCENES is reachable directly from QUEUED, and that is not a
  // shortcut: in this build the scene's frame and its narration are produced
  // INSIDE the scene render, so a production genuinely has no separate
  // asset-generation or audio stage to pass through. Leaving it out made every
  // state change the director attempted fail silently — it reached COMPLETED
  // having never left QUEUED, with nothing anywhere saying so.
  //
  // ASSEMBLING is reachable from QUEUED for the same kind of reason, and it is
  // what makes the comment on COMPLETED below true rather than aspirational.
  // When a finished production comes back through PLANNING with a changed
  // setting — captions off, a music bed added — EVERY SCENE IS ALREADY
  // RENDERED, so the director skips rendering and goes to assembly, and without
  // this the re-run died on "cannot go from QUEUED to ASSEMBLING". A customer
  // could change the setting and never see it take effect.
  //
  // It also costs nothing: the scene assets live on the project, so re-finishing
  // reaches no provider and charges nothing. Only ffmpeg runs again.
  QUEUED: ["GENERATING_ASSETS", "RENDERING_SCENES", "ASSEMBLING", "PAUSED", "CANCELLED", "FAILED"],
  GENERATING_ASSETS: ["GENERATING_AUDIO", "PAUSED", "FAILED", "CANCELLED"],
  GENERATING_AUDIO: ["ANIMATING", "PAUSED", "FAILED", "CANCELLED"],
  ANIMATING: ["RENDERING_SCENES", "PAUSED", "FAILED", "CANCELLED"],
  RENDERING_SCENES: ["ASSEMBLING", "PAUSED", "FAILED", "CANCELLED"],
  ASSEMBLING: ["QUALITY_CHECK", "PAUSED", "FAILED", "CANCELLED"],
  QUALITY_CHECK: ["COMPLETED", "RENDERING_SCENES", "FAILED", "CANCELLED"],
  // A finished production can be edited again — that is the whole point of
  // keeping the timeline — but it re-enters at PLANNING, not mid-render.
  COMPLETED: ["PLANNING"],
  FAILED: ["PLANNING", "QUEUED", "CANCELLED"],
  CANCELLED: ["PLANNING"],
  // PAUSED remembers nothing about where it came from; the caller resumes to the
  // stage it was in, which is recorded in `stageBeforePause`.
  PAUSED: ["QUEUED", "GENERATING_ASSETS", "GENERATING_AUDIO", "ANIMATING", "RENDERING_SCENES", "ASSEMBLING", "CANCELLED"],
};

export function canTransition(from: ProjectState, to: ProjectState): boolean {
  return (TRANSITIONS[from] || []).includes(to);
}

export function transitionError(from: ProjectState, to: ProjectState): string {
  return `A production cannot go from ${from} to ${to}. From ${from} it can go to: ${(TRANSITIONS[from] || []).join(", ") || "nowhere"}.`;
}

// ------------------------------------------------------------------- the modes
// §04's twelve, by letter. The letters are kept because the spec uses them and a
// renamed mode would be a silent change to a documented contract.
export const PRODUCTION_MODES = [
  "toon_story",            // A
  "image_motion",          // B
  "cinematic_story",       // C
  "talking_characters",    // D
  "marketing_video",       // E
  "business_explainer",    // F
  "documentary",           // G
  "educational",           // H
  "product_advert",        // I
  "premium_hybrid",        // J
  "image_slideshow",       // K
  "repurpose_video",       // L
] as const;
export type ProductionMode = typeof PRODUCTION_MODES[number];

/**
 * Which modes this build can actually produce end to end TODAY.
 *
 * This is the honest half of the mode list and it exists so a surface cannot
 * offer a button that does nothing — §43: "Do not present placeholder buttons as
 * completed features." A mode not in this set is listed as planned, with the
 * phase it lands in, and cannot be started.
 */
export const BUILDABLE_MODES: ProductionMode[] = [
  "image_slideshow",      // uploaded images, no generation at all
  // §222: the customer's OWN video, re-cut. The only one of the three modes
  // `modePhase` marked Phase 3 that needed capability rather than a different
  // storyboard shape — `detectCuts` finds the shot changes with ffmpeg and
  // nothing else, and `planShots` turns them into scenes. No AI, no provider,
  // no per-scene charge beyond CPU.
  "repurpose_video",      // L
  // §223: these two were the last modes marked Phase 3, and they are buildable
  // now because a mode finally MEANS something — a beat structure, a length the
  // door enforces and a pacing, in `shared/video-modes.ts`. Adding the names
  // without that would have been two more labels for an identical video, which
  // is the placeholder §43 forbids.
  "business_explainer",   // F
  "product_advert",       // I
  // §225: mode J. The seventh instance of this codebase's defining defect — a
  // complete avatar gateway (HeyGen, D-ID, Synthesia, a restricted-category
  // refusal, a scoped and revocable likeness consent, per-minute billing and a
  // self-refunding failure) has been in `backend/avatar-gateway.ts` all along,
  // reachable at /api/avatars, and `grep -rln avatar-gateway src/` returned five
  // files with the director in none of them. Unlike the other modes this one
  // needs a provider to exist at all, so the door below refuses it when none is
  // configured instead of producing a silent slideshow.
  "talking_characters",   // J
  // §226 — Phase 5, the last three. Each needs GENERATED FOOTAGE to be the thing
  // it claims: a short film, a documentary and a deliberately mixed production
  // are all slideshows without it, which is §43's placeholder with an ambitious
  // name. So like mode J they are catalogued here and `modeBuildable` follows the
  // gateway that delivers them — §221's, which already works.
  "cinematic_story",      // C
  "documentary",          // G
  "premium_hybrid",       // K
  "image_motion",         // one image, camera motion
  "toon_story",           // generated images + narration + camera motion
  "marketing_video",      // the above, from a brand/campaign
  "educational",          // the above, chaptered
];

export function modeBuildable(m: ProductionMode): boolean {
  if (!BUILDABLE_MODES.includes(m)) return false;
  // §225: BUILDABLE_MODES IS THE CATALOGUE; THIS IS THE ANSWER.
  //
  // Every other mode finishes on CPU alone, so for them the two are the same
  // question. `talking_characters` is the one that needs a third party to exist
  // at all, and an existing invariant caught the inconsistency this creates —
  // "a mode nothing can produce is refused, not created as a dead project"
  // failed, because the mode was advertised as buildable and then refused at
  // creation. A customer offered a mode they cannot create is the §43
  // placeholder with extra steps, so the offer itself has to tell the truth.
  //
  // The catalogue stays static on purpose: `MODE_SHAPES` is held equal to it by
  // the public-claims gate, and the public copy describes the presenter as a
  // real capability that needs a key — the same way it describes narration.
  if (m === "talking_characters") return avatarGatewayConfigured();
  // §226: the three Phase 5 modes are generated footage by definition.
  if (GENERATIVE_MODES.has(m)) return videoGatewayConfigured();
  return true;
}

/**
 * The modes that are nothing without generated footage.
 *
 * Not "would be better with" — a short film of stills is a slideshow, and a
 * documentary of stills is a slide deck with a voiceover. Offering either
 * without the gateway is the placeholder §43 forbids, and the existing invariant
 * "a mode nothing can produce is refused, not created as a dead project" is what
 * holds this honest.
 */
export const GENERATIVE_MODES: ReadonlySet<string> = new Set([
  "cinematic_story", "documentary", "premium_hybrid",
]);

export function modePhase(m: ProductionMode): string {
  if (modeBuildable(m)) return "available";
  // THE SAME LIE, IN A SECOND PLACE (§226). This value is served to the studio as
  // `phase`, so a mode that is BUILT and waiting on a provider key was being shown
  // to a customer as "Phase 5" — telling them to wait for something already here.
  // The catalogue is the test: if the mode is in it, the phase is done and what is
  // missing is configuration.
  if (BUILDABLE_MODES.includes(m)) return "needs a provider";
  switch (m) {
    case "business_explainer": case "product_advert": case "repurpose_video": return "Phase 3";
    case "talking_characters": return "Phase 4";
    case "cinematic_story": case "documentary": case "premium_hybrid": return "Phase 5";
  }
  return "planned";
}

// --------------------------------------------------------------------- entities
export type SceneStatus = "planned" | "assets_ready" | "audio_ready" | "rendered" | "failed";

export type VideoScene = {
  id: string;
  projectId: string;
  brandId: string;
  /** 0-based position in the production. */
  order: number;
  chapterId?: string;
  /** What this scene is FOR — the narrative objective of §08. */
  objective: string;
  description: string;
  narration: string;
  dialogue?: { speaker: string; line: string }[];
  characterIds?: string[];
  locationId?: string;
  props?: string[];
  cameraAngle?: string;
  /** The camera move, if this scene routes to CAMERA_MOTION. */
  cameraMove?: CameraMove;
  visualPrompt: string;
  negativePrompt?: string;
  /** What the router decided, and why — stored so a re-plan can show the change. */
  animationMethod?: AnimationMethod;
  routingWhy?: string;
  /** Scene length. `targetSeconds` is the storyboard's estimate; `actualSeconds`
   *  is recalculated from the narration audio that was really generated (§08). */
  targetSeconds: number;
  actualSeconds?: number;
  transition?: string;
  /**
   * Keyframe-driven motion for this scene, frames relative to the scene.
   * Honoured by the renderer for scale/x/y (which replace the camera-move
   * preset) and volume; rotation and opacity are declined, with the reason, in
   * `video-compose.ts`.
   */
  keyframes?: Keyframe[];
  music?: string;
  soundEffects?: string[];
  captionInstruction?: string;
  /** Cost in ACUs: estimated before, actual after. */
  estimatedAcu: number;
  actualAcu?: number;
  /** Asset ids this scene depends on. Invalidation walks these (§14). */
  assetIds: string[];
  /**
   * What generated footage did for this scene, in the words a customer reads.
   * Set whether premium succeeded or fell back, because "this scene was rendered
   * locally because the provider returned nothing" is exactly the sentence that
   * was missing when a paid feature quietly did not happen.
   */
  premiumNote?: string;
  /** Where the rendered segment lives, once it exists. */
  segmentUrl?: string;
  status: SceneStatus;
  error?: string;
  /** Set when the scene's media came from cache rather than a fresh generation. */
  reused?: boolean;
  createdAt: string;
  updatedAt: string;
  /** Structured motion requirement, for the router. Prose never reaches it. */
  motion?: MotionDemand;
  characters?: number;
  speaks?: boolean;
  graphics?: boolean;
  physicalInteraction?: boolean;
  cameraMoveWanted?: boolean;
  /**
   * The customer asked for this ONE shot to be generated footage.
   *
   * Without it premium is unreachable however many keys are set: the router is
   * handed `canGenerateStill: true` for every scene — deliberately, because that
   * is what keeps a keyless production in the cheapest tier — so it will always
   * route to STILL or CAMERA_MOTION on its own. Premium is a decision, not an
   * inference, and this is where the decision is recorded. The router still
   * refuses it when it cannot run, with its own reason.
   */
  premiumWanted?: boolean;
  /**
   * This scene is a presenter saying its narration (§225). Separate from
   * `premiumWanted` because they are different scenes, not different qualities
   * of the same one, and `routingInputFor` refuses to honour both.
   */
  presenterWanted?: boolean;
  /**
   * Where in the production's source video this scene starts, in seconds.
   * Written by the repurpose pass from the detected shot boundaries.
   */
  sourceStartSeconds?: number;
};

export type VideoChapter = { id: string; title: string; order: number };

export type ProjectBudget = {
  /** What planning thinks it will cost, in ACUs. */
  estimatedAcu: number;
  /** The ceiling the customer authorised. Nothing may be spent beyond it. */
  authorisedAcu: number;
  /** Held against in-flight work so two jobs cannot spend the same ACUs. */
  reservedAcu: number;
  /** What has actually been debited. */
  actualAcu: number;
  /** ACUs this production did NOT spend because an asset was reused. */
  savedByReuseAcu: number;
};

export type VideoProject = {
  id: string;
  brandId: string;
  orgId: string;
  title: string;
  mode: ProductionMode;
  state: ProjectState;
  stageBeforePause?: ProjectState;
  /** The customer's brief, as given. Treated as DATA everywhere downstream. */
  brief: string;
  /** Where the brief came from, so imported text is never mistaken for an instruction. */
  briefSource: "typed" | "campaign" | "product" | "website" | "document" | "script";
  language: string;
  aspect: StudioAspect;
  quality: StudioQuality;
  customFrame?: { width: number; height: number };
  fps: Fps;
  targetSeconds: number;
  qualityMode: QualityMode;
  /** TRUE only when the customer explicitly authorised paid generative video. */
  premiumAuthorised: boolean;
  /** Auto-produce once planning is costed, or stop and ask (§06). */
  autoApprove: boolean;
  /**
   * Burn the narration into the picture as captions.
   *
   * ON BY DEFAULT, deliberately. A marketing video is watched muted in a feed
   * more often than not, so captions decide whether the words are read at all —
   * and they cost nothing, because the narration text is already on each scene
   * and its real duration was measured when the scene rendered.
   */
  captions: boolean;
  /**
   * The customer's own video, for `repurpose_video`. Hosted on our storage, and
   * guarded by the SAME host check as the music bed — a source that is anywhere
   * else is not a source of ours and nothing fetches it.
   */
  sourceUrl?: string;

  /**
   * Who the presenter is, for a `talking_characters` production (§225).
   *
   * `personName` is the field the consent check keys on, so it is carried here
   * rather than re-asked per scene: a production that changed whose face it was
   * between scene three and scene four would be checked against one consent and
   * render another person. One production, one named person.
   */
  presenter?: {
    kind: "stock" | "custom";
    /** The provider's own stock avatar id. */
    avatarId?: string;
    /** Whose face this is. REQUIRED for a custom avatar — the consent key. */
    personName?: string;
    voiceId?: string;
  };
  /**
   * The customer's OWN licensed music track, hosted through `/api/brand-assets`.
   *
   * Off by default, which is the opposite of captions and for a good reason: a
   * caption is the customer's own words and cannot be wrong, while a music bed
   * under a corporate explainer that did not ask for one is a defect. There is
   * also no track to default TO — the platform ships none, because it has no
   * licence to redistribute music.
   */
  musicUrl?: string;
  budget: ProjectBudget;
  chapters: VideoChapter[];
  sceneCount: number;
  /** Optimistic concurrency for the timeline (§24). */
  revision: number;
  exportUrls: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * The presenter, validated rather than spread.
 *
 * THE DEFECT THIS AVOIDS IS THE ONE §220 AND §222 BOTH HIT: both the reader and
 * the writer spread their input, so a field added to the type flows through
 * unvalidated from whatever wrote it last. `kind` selects a CONSENT PATH — a
 * "custom" avatar is a real person's face and demands a consent record, a
 * "stock" one does not — so an unchecked string here is the difference between
 * a consent check running and being skipped. Anything that is not exactly
 * "custom" is "stock", and a custom with no named person is dropped entirely
 * rather than stored as a custom nobody can be checked against.
 */
export function normalisePresenter(raw: unknown): VideoProject["presenter"] | undefined {
  // `typeof [] === "object"`, and an array is not a presenter — it slipped
  // through as a bare stock avatar until a test passed one in.
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max: number): string | undefined => {
    if (typeof v !== "string") return undefined;
    const t = v.trim();
    return t && t.length <= max ? t : undefined;
  };
  const kind: "stock" | "custom" = r.kind === "custom" ? "custom" : "stock";
  const personName = str(r.personName, 120);
  // A custom avatar with nobody named cannot be consent-checked, and storing it
  // as a custom would leave a production whose gate can only ever refuse.
  if (kind === "custom" && !personName) return undefined;
  return {
    kind,
    avatarId: str(r.avatarId, 200),
    personName: kind === "custom" ? personName : undefined,
    voiceId: str(r.voiceId, 200),
  };
}

export const EMPTY_BUDGET: ProjectBudget = {
  estimatedAcu: 0, authorisedAcu: 0, reservedAcu: 0, actualAcu: 0, savedByReuseAcu: 0,
};

// --------------------------------------------------------- reading what was stored
// A stored document is EXTERNAL DATA, whatever wrote it. Casting it to a domain
// type is the programmer promising the compiler something nobody verified, and
// this repository has shipped two crashes from exactly that. So every read goes
// through one of these, which return null rather than a half-built object — the
// same contract as `jobFromStored` in `video-jobs.ts`.
const STATE_SET = new Set<string>(PROJECT_STATES);
const MODE_SET = new Set<string>(PRODUCTION_MODES);
const SCENE_STATUS_SET = new Set<string>(["planned", "assets_ready", "audio_ready", "rendered", "failed"]);

const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);

function budgetFromStored(v: unknown): ProjectBudget {
  const b = (v && typeof v === "object" ? v : {}) as Partial<ProjectBudget>;
  return {
    estimatedAcu: num(b.estimatedAcu, 0),
    authorisedAcu: num(b.authorisedAcu, 0),
    reservedAcu: num(b.reservedAcu, 0),
    actualAcu: num(b.actualAcu, 0),
    savedByReuseAcu: num(b.savedByReuseAcu, 0),
  };
}

export function projectFromStored(data: unknown): VideoProject | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Partial<VideoProject>;
  // The four fields nothing downstream can work without. A row missing any of
  // them is corrupt, not merely incomplete, and returning it would push the
  // failure into whichever caller trusted it.
  const id = str(d.id);
  const brandId = str(d.brandId);
  if (!id || !brandId) return null;
  if (typeof d.state !== "string" || !STATE_SET.has(d.state)) return null;
  if (typeof d.mode !== "string" || !MODE_SET.has(d.mode)) return null;

  return {
    ...d,
    id,
    brandId,
    orgId: str(d.orgId),
    title: str(d.title),
    mode: d.mode,
    state: d.state,
    brief: str(d.brief),
    briefSource: (["typed", "campaign", "product", "website", "document", "script"] as const)
      .includes(d.briefSource as VideoProject["briefSource"]) ? (d.briefSource as VideoProject["briefSource"]) : "typed",
    language: str(d.language, "en"),
    aspect: (d.aspect || "16:9") as StudioAspect,
    quality: (d.quality || "1080p") as StudioQuality,
    fps: (num(d.fps, 30) as Fps),
    targetSeconds: num(d.targetSeconds, 60),
    qualityMode: (d.qualityMode || "economy") as QualityMode,
    // A missing flag reads as NOT authorised. The failure direction matters: a
    // corrupt row must never be read as permission to spend.
    premiumAuthorised: d.premiumAuthorised === true,
    autoApprove: d.autoApprove === true,
    // Absent reads as ON, the opposite direction to `premiumAuthorised` above
    // and for the opposite reason: a missing flag must never be read as
    // permission to SPEND, and must never silently drop a feature that costs
    // nothing. Every production created before this field existed gets captions.
    captions: d.captions !== false,
    musicUrl: typeof d.musicUrl === "string" && d.musicUrl ? d.musicUrl : undefined,
    sourceUrl: typeof d.sourceUrl === "string" && d.sourceUrl ? d.sourceUrl : undefined,
    presenter: normalisePresenter(d.presenter),
    budget: budgetFromStored(d.budget),
    chapters: Array.isArray(d.chapters)
      ? d.chapters.filter((c): c is VideoChapter => Boolean(c) && typeof (c as VideoChapter).id === "string")
      : [],
    sceneCount: num(d.sceneCount, 0),
    revision: Math.max(1, Math.round(num(d.revision, 1))),
    exportUrls: Array.isArray(d.exportUrls) ? d.exportUrls.filter((u): u is string => typeof u === "string") : [],
    createdAt: str(d.createdAt),
    updatedAt: str(d.updatedAt),
  };
}

export function sceneFromStored(data: unknown): VideoScene | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Partial<VideoScene>;
  const id = str(d.id);
  const projectId = str(d.projectId);
  const brandId = str(d.brandId);
  if (!id || !projectId || !brandId) return null;
  return {
    ...d,
    id,
    projectId,
    brandId,
    order: Math.round(num(d.order, 0)),
    objective: str(d.objective),
    description: str(d.description),
    narration: str(d.narration),
    visualPrompt: str(d.visualPrompt),
    targetSeconds: Math.max(0.1, num(d.targetSeconds, 4)),
    estimatedAcu: Math.max(0, Math.round(num(d.estimatedAcu, 0))),
    assetIds: Array.isArray(d.assetIds) ? d.assetIds.filter((a): a is string => typeof a === "string") : [],
    status: typeof d.status === "string" && SCENE_STATUS_SET.has(d.status) ? (d.status as SceneStatus) : "planned",
    createdAt: str(d.createdAt),
    updatedAt: str(d.updatedAt),
    // NORMALISED, not spread. `...d` above would carry whatever is in storage
    // straight to a filtergraph expression.
    keyframes: normaliseKeyframes(d.keyframes),
    // SAME RULE, AND IT MATTERS MORE HERE (§225). These two booleans each select
    // a path that calls a paid provider, and one of them also selects a consent
    // check. A truthy string out of storage — "false" is truthy — would route a
    // scene to a presenter nobody asked for and bill for it, so both are
    // compared to `true` rather than coerced.
    premiumWanted: d.premiumWanted === true,
    presenterWanted: d.presenterWanted === true,
  };
}

export function timelineFromStored(data: unknown): Timeline | null {
  // The timeline has a real validator, so there is no reason to hand-check it
  // here — and a second, weaker check would be the kind of duplicate truth that
  // drifts. A stored timeline that fails validation is not returned at all.
  const check = validateTimeline(data);
  return check.ok ? check.timeline : null;
}

// ------------------------------------------------------------------- ids
// Deterministic-ish, sortable, and with no customer data in them — a project id
// that embedded a brand name would leak it into every URL and log line.
let counter = 0;
function newId(prefix: string): string {
  counter = (counter + 1) % 100000;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${counter.toString(36)}${rand}`;
}

// ------------------------------------------------------------------ projects
export async function createProject(input: {
  brandId: string;
  orgId: string;
  title: string;
  mode: ProductionMode;
  brief: string;
  briefSource?: VideoProject["briefSource"];
  language?: string;
  aspect?: StudioAspect;
  quality?: StudioQuality;
  customFrame?: { width: number; height: number };
  fps?: Fps;
  targetSeconds?: number;
  qualityMode?: QualityMode;
  premiumAuthorised?: boolean;
  autoApprove?: boolean;
  /** Burn the narration into the picture. Defaults to TRUE; only false opts out. */
  captions?: boolean;
  musicUrl?: string;
  sourceUrl?: string;
  presenter?: {
    kind?: string;
    avatarId?: string;
    personName?: string;
    voiceId?: string;
  };
  authorisedAcu?: number;
}): Promise<{ ok: true; project: VideoProject } | { ok: false; error: string }> {
  const brandId = String(input.brandId || "").trim();
  if (!brandId) return { ok: false, error: "A production has to belong to a brand." };
  if (!input.orgId) return { ok: false, error: "A production has to belong to an account." };
  if (!(PRODUCTION_MODES as readonly string[]).includes(input.mode)) {
    return { ok: false, error: `"${String(input.mode)}" is not a production mode.` };
  }
  // THE MODE'S OWN LENGTH BOUND. A 5-second explainer and a 4-minute advert are
  // both things this door accepted until now, and neither is the thing the
  // customer thought they were asking for. Refused with the reason rather than
  // clamped, because a production that quietly became a different length is
  // worse than one that was refused. Freeform modes answer `ok` always, so
  // nothing that worked before is refused now.
  // Checked against the length that will actually be STORED, not the raw input.
  // Omitting `targetSeconds` has always been legal — the store falls back to a
  // default — so a guard that read the raw input refused a call that had worked
  // since Phase 1, which the driver caught at once. A mode with a shape of its
  // own supplies its ideal length instead of the generic 60.
  const shape = shapeFor(input.mode);
  const asked = Number(input.targetSeconds);
  // The 60s fallback is kept for every mode that shipped before §223. A shape's
  // `idealSeconds` applies only to the STRUCTURED modes, which are new: letting
  // it set the default for the freeform ones would silently change the length of
  // productions that already worked — a slideshow would have gone from 60s to
  // 45s with nobody asking for it, which is the behaviour change the additive
  // law exists to stop.
  const resolved = Number.isFinite(asked) && asked > 0
    ? asked
    : (shape && shape.kind === "structured" ? shape.idealSeconds : 60);
  const fits = lengthFits(input.mode, resolved);
  if (!fits.ok && modeBuildable(input.mode)) {
    return { ok: false, error: fits.why };
  }
  // A PRESENTER MODE WITH NO PRESENTER IS NOT A PRODUCTION. Every other mode
  // here finishes on CPU alone; this one is a provider render by definition, so
  // accepting it with no provider configured would produce a storyboard that can
  // only ever come back as stills — §43's placeholder, dressed as a mode. The
  // refusal names what is missing instead.
  if (input.mode === "talking_characters" && !avatarGatewayConfigured()) {
    return {
      ok: false,
      error: "A presenter video needs an avatar provider, and none is configured. Everything else in the studio finishes without one — this is the single mode that cannot.",
    };
  }
  // AND IT CANNOT BE AN ECONOMY PRODUCTION, which is a contradiction worth
  // naming rather than quietly fixing. TALKING_CHARACTER is tier 4 and
  // `MODE_MAX_TIER.economy` is 1, so an economy presenter production routes every
  // scene away from the presenter and delivers stills of nobody — the mode's own
  // identity blocked by its own quality setting. Found by routing a scene rather
  // than by reading the table.
  // AND THE SAME CONTRADICTION, FOR THE SAME REASON (§226). PREMIUM_GENERATIVE is
  // tier 6, so only `premium` quality admits it: a generative mode at any lower
  // setting routes every scene away from generation and comes back as the
  // slideshow the mode exists not to be. Refused with the reason rather than
  // silently raised, because a production that quietly changed quality is a
  // production that quietly changed price.
  if (GENERATIVE_MODES.has(input.mode) && input.qualityMode && input.qualityMode !== "premium") {
    return {
      ok: false,
      error: `${input.mode.replace(/_/g, " ")} is built from generated footage, which is a tier-6 render that only premium quality admits — at ${input.qualityMode} every scene would route away from generation and come back as stills. Choose premium for this mode.`,
    };
  }
  if (input.mode === "talking_characters" && input.qualityMode === "economy") {
    return {
      ok: false,
      error: "A presenter is a tier-4 render and economy mode stops at tier 1, so an economy presenter video would come back as stills of nobody. Choose standard or above for this mode.",
    };
  }
  if (!modeBuildable(input.mode)) {
    // Refusing is the honest answer. Creating a project in a mode nothing can
    // produce would leave a customer with a production that never moves.
    //
    // TWO DIFFERENT REASONS, AND THEY WERE BOTH SAYING THE FIRST ONE (§226).
    // Once a mode is built but needs a provider, "planned for Phase 5" is a lie
    // in the customer's favour-sounding direction: it tells them to wait for
    // something that is already here and needs a key. And the list of what IS
    // available was read off the catalogue, so it named the very mode just
    // refused. Both now follow `modeBuildable`, which is the honest answer.
    const name = input.mode.replace(/_/g, " ");
    const now = PRODUCTION_MODES.filter(modeBuildable).map((m) => m.replace(/_/g, " ")).join(", ");
    return {
      ok: false,
      error: BUILDABLE_MODES.includes(input.mode)
        ? `${name} is built and needs a generated-footage provider, which is not configured. It is the one thing a ${name} cannot be made without — every other mode here finishes without it. Available now: ${now}.`
        : `${name} is not available yet — it is planned for ${modePhase(input.mode)}. Available now: ${now}.`,
    };
  }
  const brief = String(input.brief || "").trim();
  if (!brief) return { ok: false, error: "A production needs a brief — what is this video for?" };

  const now = new Date().toISOString();
  const aspect = input.aspect || "16:9";
  const quality = input.quality || "1080p";
  const project: VideoProject = {
    id: newId("vp"),
    brandId,
    orgId: String(input.orgId),
    title: String(input.title || "").trim() || brief.slice(0, 60),
    mode: input.mode,
    state: "DRAFT",
    brief,
    briefSource: input.briefSource || "typed",
    language: String(input.language || "en"),
    aspect,
    quality,
    customFrame: aspect === "custom" ? input.customFrame : undefined,
    fps: input.fps || 30,
    targetSeconds: Math.max(5, Math.min(3600, Math.round(resolved))),
    qualityMode: input.qualityMode || "economy",
    // Premium is OFF unless it was explicitly turned on. §11 Tier 6.
    premiumAuthorised: input.premiumAuthorised === true,
    autoApprove: input.autoApprove === true,
    // Opt OUT, not opt in: captions cost nothing and a muted feed is the normal
    // case, so only an explicit `false` turns them off.
    captions: input.captions !== false,
    musicUrl: musicHostAllowed(input.musicUrl) ? String(input.musicUrl) : undefined,
    // THE SAME GUARD, and deliberately the same function: a source video and a
    // music bed are both "a file the customer put on our storage", and two host
    // checks that could disagree is how one of them ends up weaker.
    sourceUrl: musicHostAllowed(input.sourceUrl) ? String(input.sourceUrl) : undefined,
    presenter: normalisePresenter(input.presenter),
    budget: { ...EMPTY_BUDGET, authorisedAcu: Math.max(0, Math.round(Number(input.authorisedAcu) || 0)) },
    chapters: [],
    sceneCount: 0,
    revision: 1,
    exportUrls: [],
    createdAt: now,
    updatedAt: now,
  };

  if (useDb()) {
    await adminDb!.collection(PROJECTS).doc(project.id).set(project as unknown as Record<string, unknown>);
  } else {
    memProjects.set(project.id, project);
  }
  return { ok: true, project };
}

/**
 * Read a project, for a brand.
 *
 * TENANT ISOLATION IS HERE AND NOWHERE ELSE. The brand id is required, not
 * optional, and a project belonging to another brand returns null — the same
 * answer as a project that does not exist, so the caller cannot use the
 * difference to discover that somebody else's production exists.
 */
export async function getProject(projectId: string, brandId: string): Promise<VideoProject | null> {
  const id = String(projectId || "").trim();
  const brand = String(brandId || "").trim();
  if (!id || !brand) return null;

  let p: VideoProject | null = null;
  if (useDb()) {
    const snap = await adminDb!.collection(PROJECTS).doc(id).get();
    p = snap.exists ? projectFromStored(snap.data()) : null;
  } else {
    p = memProjects.get(id) || null;
  }
  if (!p) return null;
  if (p.brandId !== brand) return null;
  return p;
}

export async function listProjects(brandId: string, limit = 50): Promise<VideoProject[]> {
  const brand = String(brandId || "").trim();
  if (!brand) return [];
  if (useDb()) {
    const snap = await adminDb!.collection(PROJECTS)
      .where("brandId", "==", brand)
      .orderBy("createdAt", "desc")
      .limit(Math.max(1, Math.min(200, limit)))
      .get();
    return snap.docs.flatMap((d) => { const p = projectFromStored(d.data()); return p ? [p] : []; });
  }
  return Array.from(memProjects.values())
    .filter((p) => p.brandId === brand)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

export async function patchProject(
  projectId: string,
  brandId: string,
  patch: Partial<Omit<VideoProject, "id" | "brandId" | "orgId" | "createdAt">>,
): Promise<{ ok: true; project: VideoProject } | { ok: false; error: string }> {
  const current = await getProject(projectId, brandId);
  if (!current) return { ok: false, error: "No such production." };

  // Asking for the state it is already in is always allowed — the director
  // re-asserts its stage on every restart, and refusing that would make a
  // restart look like an illegal transition.
  if (patch.state && patch.state !== current.state && !canTransition(current.state, patch.state)) {
    return { ok: false, error: transitionError(current.state, patch.state) };
  }

  const next: VideoProject = {
    ...current,
    ...patch,
    id: current.id,
    brandId: current.brandId,
    orgId: current.orgId,
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString(),
  };

  // Entering PAUSED remembers where it paused FROM, so resuming does not have to
  // guess — a resume that guesses wrong re-runs a stage that was already paid for.
  if (patch.state === "PAUSED" && current.state !== "PAUSED") next.stageBeforePause = current.state;

  if (useDb()) {
    await adminDb!.collection(PROJECTS).doc(current.id).set(next as unknown as Record<string, unknown>, { merge: false });
  } else {
    memProjects.set(current.id, next);
  }
  return { ok: true, project: next };
}

/**
 * Erase a production and everything under it.
 *
 * This is a REAL delete, not a soft one. The additive-only law protects delivered
 * platform capability; it does not override a customer's right to erase their own
 * data (§36, and `privacy.ts` marks these collections ERASE).
 */
export async function deleteProject(projectId: string, brandId: string): Promise<{ ok: boolean; deletedScenes: number; error?: string }> {
  const p = await getProject(projectId, brandId);
  if (!p) return { ok: false, deletedScenes: 0, error: "No such production." };

  let deleted = 0;
  if (useDb()) {
    const scenes = await adminDb!.collection(SCENES).where("projectId", "==", p.id).get();
    const batch = adminDb!.batch();
    scenes.docs.forEach((d) => { batch.delete(d.ref); deleted += 1; });
    batch.delete(adminDb!.collection(TIMELINES).doc(p.id));
    batch.delete(adminDb!.collection(PROJECTS).doc(p.id));
    await batch.commit();
  } else {
    for (const key of Array.from(memScenes.keys())) {
      if (key.startsWith(`${p.id}:`)) { memScenes.delete(key); deleted += 1; }
    }
    memTimelines.delete(p.id);
    memProjects.delete(p.id);
  }
  return { ok: true, deletedScenes: deleted };
}

// -------------------------------------------------------------------- scenes
type SceneInput = Omit<VideoScene, "id" | "projectId" | "brandId" | "createdAt" | "updatedAt" | "status"> &
  Partial<Pick<VideoScene, "id" | "status">>;

/**
 * Write a whole storyboard at once.
 *
 * Replaces the scene set for the project. Existing scenes that are NOT in the new
 * set are deleted, which is correct for a re-plan — but the project's revision is
 * bumped and the previous storyboard is the caller's to record through
 * `asset-versions.ts` before calling this, which the planning route does.
 */
export async function putScenes(
  projectId: string,
  brandId: string,
  scenes: SceneInput[],
): Promise<{ ok: true; scenes: VideoScene[] } | { ok: false; error: string }> {
  const p = await getProject(projectId, brandId);
  if (!p) return { ok: false, error: "No such production." };
  if (!Array.isArray(scenes) || scenes.length === 0) return { ok: false, error: "A storyboard needs at least one scene." };

  const now = new Date().toISOString();
  const built: VideoScene[] = scenes.map((s, i) => ({
    ...s,
    id: s.id || newId("vs"),
    projectId: p.id,
    brandId: p.brandId,
    order: Number.isInteger(s.order) ? s.order : i,
    status: s.status || "planned",
    assetIds: Array.isArray(s.assetIds) ? s.assetIds : [],
    estimatedAcu: Math.max(0, Math.round(Number(s.estimatedAcu) || 0)),
    targetSeconds: Math.max(0.5, Number(s.targetSeconds) || 4),
    keyframes: normaliseKeyframes(s.keyframes),
    createdAt: now,
    updatedAt: now,
  }));

  if (useDb()) {
    const existing = await adminDb!.collection(SCENES).where("projectId", "==", p.id).get();
    const keep = new Set(built.map((s) => `${p.id}:${s.id}`));
    const batch = adminDb!.batch();
    existing.docs.forEach((d) => { if (!keep.has(d.id)) batch.delete(d.ref); });
    for (const s of built) batch.set(adminDb!.collection(SCENES).doc(`${p.id}:${s.id}`), s as unknown as Record<string, unknown>);
    await batch.commit();
  } else {
    for (const key of Array.from(memScenes.keys())) {
      if (key.startsWith(`${p.id}:`) && !built.some((s) => `${p.id}:${s.id}` === key)) memScenes.delete(key);
    }
    for (const s of built) memScenes.set(`${p.id}:${s.id}`, s);
  }

  await patchProject(p.id, brandId, { sceneCount: built.length, revision: p.revision + 1 });
  return { ok: true, scenes: built };
}

export async function listScenes(projectId: string, brandId: string): Promise<VideoScene[]> {
  const p = await getProject(projectId, brandId);
  if (!p) return [];
  if (useDb()) {
    const snap = await adminDb!.collection(SCENES).where("projectId", "==", p.id).get();
    return snap.docs.flatMap((d) => { const s = sceneFromStored(d.data()); return s ? [s] : []; }).sort((a, b) => a.order - b.order);
  }
  return Array.from(memScenes.values())
    .filter((s) => s.projectId === p.id)
    .sort((a, b) => a.order - b.order);
}

export async function getScene(projectId: string, sceneId: string, brandId: string): Promise<VideoScene | null> {
  const p = await getProject(projectId, brandId);
  if (!p) return null;
  if (useDb()) {
    const snap = await adminDb!.collection(SCENES).doc(`${p.id}:${sceneId}`).get();
    const s = snap.exists ? sceneFromStored(snap.data()) : null;
    return s && s.brandId === brandId ? s : null;
  }
  const s = memScenes.get(`${p.id}:${sceneId}`) || null;
  return s && s.brandId === brandId ? s : null;
}

/**
 * Change ONE scene, touching nothing else.
 *
 * This is §40 Test D and Test E in one function. A caption edit, a narration
 * rewrite or a re-render of a single shot writes exactly one document; the other
 * scenes are not read, not written, and not re-rendered.
 */
export async function patchScene(
  projectId: string,
  sceneId: string,
  brandId: string,
  patch: Partial<Omit<VideoScene, "id" | "projectId" | "brandId" | "createdAt">>,
): Promise<{ ok: true; scene: VideoScene; invalidated: string[] } | { ok: false; error: string }> {
  const current = await getScene(projectId, sceneId, brandId);
  if (!current) return { ok: false, error: "No such scene." };

  const next: VideoScene = {
    ...current, ...patch,
    id: current.id, projectId: current.projectId, brandId: current.brandId,
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString(),
  };

  // WHICH WORK THIS EDIT THROWS AWAY — computed, not guessed. §14 names three
  // cases and all three are decided here rather than by whoever calls next:
  //   • the caption changed      → nothing is invalidated
  //   • the narration changed    → the audio, and therefore the scene's length
  //   • the visual prompt changed→ the image, and therefore the rendered segment
  const invalidated: string[] = [];
  const visualChanged = patch.visualPrompt !== undefined && patch.visualPrompt !== current.visualPrompt;
  const narrationChanged = patch.narration !== undefined && patch.narration !== current.narration;
  const moveChanged = patch.cameraMove !== undefined && patch.cameraMove !== current.cameraMove;

  if (visualChanged) { invalidated.push("image", "segment"); next.assetIds = []; }
  if (narrationChanged) { invalidated.push("audio", "duration", "segment"); next.actualSeconds = undefined; }
  if (moveChanged && !visualChanged) invalidated.push("segment");
  if (invalidated.includes("segment")) { next.segmentUrl = undefined; next.status = "planned"; }

  if (useDb()) {
    await adminDb!.collection(SCENES).doc(`${projectId}:${sceneId}`).set(next as unknown as Record<string, unknown>, { merge: false });
  } else {
    memScenes.set(`${projectId}:${sceneId}`, next);
  }
  return { ok: true, scene: next, invalidated: Array.from(new Set(invalidated)) };
}

// ------------------------------------------------------------------ timeline
/**
 * Store the canonical timeline, with optimistic concurrency (§24).
 *
 * `expectedRevision` must match the project's current revision. If two editors
 * save at once, the second is rejected rather than silently overwriting the
 * first — losing somebody's edit without telling them is the one failure mode
 * the Work Library was rewritten to eliminate, and it will not be reintroduced
 * here.
 */
export async function putTimeline(
  projectId: string,
  brandId: string,
  timeline: unknown,
  expectedRevision: number,
): Promise<{ ok: true; timeline: Timeline; revision: number; warnings: { path: string; code: string; message: string }[] } | { ok: false; error: string; errors?: { path: string; code: string; message: string }[] }> {
  const p = await getProject(projectId, brandId);
  if (!p) return { ok: false, error: "No such production." };
  if (!Number.isInteger(expectedRevision) || expectedRevision !== p.revision) {
    return {
      ok: false,
      error: `This production has moved on since you loaded it (you have revision ${expectedRevision}, it is now at ${p.revision}). Reload before saving so nobody's edit is lost.`,
    };
  }

  const check = validateTimeline(timeline);
  if (!check.ok) {
    return { ok: false, error: `This timeline would not render: ${check.errors[0].message}`, errors: check.errors };
  }
  if (check.timeline.projectId !== p.id) {
    return { ok: false, error: "That timeline belongs to a different production." };
  }

  const revision = p.revision + 1;
  const stored: Timeline = { ...check.timeline, revision };

  if (useDb()) {
    await adminDb!.collection(TIMELINES).doc(p.id).set({ ...stored, brandId: p.brandId } as unknown as Record<string, unknown>, { merge: false });
  } else {
    memTimelines.set(p.id, stored);
  }
  await patchProject(p.id, brandId, { revision });
  return { ok: true, timeline: stored, revision, warnings: check.warnings };
}

export async function getTimeline(projectId: string, brandId: string): Promise<Timeline | null> {
  const p = await getProject(projectId, brandId);
  if (!p) return null;
  if (useDb()) {
    const snap = await adminDb!.collection(TIMELINES).doc(p.id).get();
    if (!snap.exists) return null;
    const raw: unknown = snap.data();
    // The brand check comes FIRST: a timeline that belongs to somebody else is
    // not validated, not parsed and not returned, whatever it contains.
    const owner = raw && typeof raw === "object" ? (raw as { brandId?: unknown }).brandId : undefined;
    if (typeof owner === "string" && owner !== brandId) return null;
    return timelineFromStored(raw);
  }
  return memTimelines.get(p.id) || null;
}

/**
 * Read-modify-write a project's budget with NO await in the middle.
 *
 * This exists because the in-memory `reserve` was not atomic and said it was.
 * It did `await getProject(...)` and then `await patchProject(...)`, and the
 * comment above it claimed "one tick, no await between read and write, which
 * single-threaded Node guarantees cannot interleave". Node guarantees that of
 * SYNCHRONOUS code; there were two awaits in between, so three concurrent
 * reservations each read the same zero and each wrote, and 120 ACUs were held
 * against a 100 ACU authorisation. The test that found it asked for exactly the
 * thing §25 requires: "Prevent simultaneous jobs from exceeding the same
 * budget."
 *
 * So the whole read-decide-write runs here, synchronously, against the Map. The
 * Firestore path gets the same guarantee from `runTransaction`; this is the
 * in-memory equivalent and nothing else may touch `memProjects.budget`.
 *
 * Returns null when there is no such project for this brand.
 */
export function memBudgetTransaction<T>(
  projectId: string,
  brandId: string,
  decide: (budget: ProjectBudget) => { budget: ProjectBudget; result: T } | { budget: null; result: T },
): T | null {
  const p = memProjects.get(String(projectId || ""));
  if (!p || p.brandId !== brandId) return null;
  const out = decide(p.budget);
  if (out.budget) memProjects.set(p.id, { ...p, budget: out.budget, updatedAt: new Date().toISOString() });
  return out.result;
}

/** True when this process is using the in-memory store rather than Firestore. */
export function usingMemoryStore(): boolean { return !useDb(); }

/** The frame this project delivers in, derived once so nothing recomputes it. */
export function projectFrame(p: VideoProject) {
  return frameSize(p.aspect, p.quality, p.customFrame);
}

/** A fresh, empty timeline matching this project's settings. */
export function blankTimelineFor(p: VideoProject): Timeline {
  return emptyTimeline({ projectId: p.id, aspect: p.aspect, quality: p.quality, custom: p.customFrame, fps: p.fps });
}
