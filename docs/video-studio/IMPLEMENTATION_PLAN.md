# MarketWar OS — Native AI Video Production Studio

## Implementation plan (spec §01 deliverable)

**Status: Phase 1 + Phase 2 slice landing. Phases 3–7 are planned, not built.**
This document is written from an actual inspection of the repository, as §01
requires, and it says which of the spec's 44 sections are **already built**, which
are **partly built**, and which are **genuinely absent**. Nothing in it is a
forecast dressed up as a result.

---

## 0. The single most important discovery

> **§01: "Never assume that a component does not exist before inspecting the
> repository."**

MarketWar OS already contains a substantial video production stack. A literal
reading of the spec — "create a new MARKET WAR Video Studio with the following
integrated modules" — would have produced a second rendering layer, a second job
queue, a second asset store and a second money path, which the spec itself
forbids in its own opening paragraph ("Do not introduce duplicate … billing …
or asset management systems") and which the repository's additive-only law
forbids outright.

**What already exists** (verified by reading the files, not by grep alone):

| Module | Lines | What it already does |
|---|---:|---|
| `src/backend/video-gateway.ts` | 1,211 | One door to every video model. Veo (Gemini) + Sora, env-gated, REST-only. Async job model: `startVideoRender` → `getVideoRender`. Segment planning for lengths beyond a model's single-render ceiling, per-provider cost per second, ACU maths, `videoLengthOptions`, `withheldLengths` (lengths we refuse to sell because we cannot deliver them). Degrades to a deterministic demo job with no key. |
| `src/backend/video-jobs.ts` | 535 | The durable render queue. Firestore-backed, transactional claim so two workers cannot take one job, stale-job reclaim so a dying worker never loses work, progress reporting, **ACUs charged on enqueue and refunded on failure**. |
| `src/backend/ffmpeg-recipes.ts` | 229 | The FFmpeg command for each job kind, defined **once**. Returns `RenderPass[]` with `$IN`/`$OUT`/`$ASSET` placeholders and **argument arrays, never shell strings** — §36's "invoke rendering binaries using safe argument arrays" is already satisfied. |
| `src/backend/ffmpeg-cloud.ts` | 341 | Hosted FFmpeg executor (presign → upload → confirm → transcode → poll → download), with the three places the vendor's published docs are wrong recorded in the header. |
| `worker/` | Dockerfile + `index.mjs` | The self-hosted FFmpeg worker container. Same recipes, different CPU. |
| `src/backend/image-gateway.ts` | 607 | One door to every image provider: Gemini, OpenAI GPT Image, FLUX. **Brand safety is already enforced the way §13 wants it**: the logo is overlaid programmatically and on-image text is rendered by us with exact spelling — the model is never asked to draw lettering. With no key at all it renders a real brand-safe SVG creative, so the whole path is testable keyless. |
| `src/backend/voice.ts` | 252 | Real TTS bytes (ElevenLabs), voice listing, dubbing start/poll/fetch, voice isolation, 29-language dub list. Billed per 1,000 characters / per minute. |
| `src/backend/transcribe.ts` | 134 | Whisper → **real SRT and VTT with word-level timestamps**, segment tightening. |
| `src/backend/clip-finder.ts` | 412 | Long video → clip candidates from real Whisper segments. Hook/body signal scoring, overlap de-duplication, per-clip SRT. |
| `src/backend/video-intelligence.ts` | 275 | Genre detection, moment ranking, **8-dimension** commercial scoring (a dimension whose inputs were never measured returns `null` and says so), reframe/caption/B-roll specs. |
| `src/backend/avatar-gateway.ts` | 1,339 | HeyGen avatars — talking-head generation and translation. |
| `src/backend/asset-versions.ts` | 256 | Version chains over customer work. Never overwrite. |
| `src/shared/render-brief.ts` | 211 | **Pre-spend brief review.** Refuses or warns before a penny is spent: words-in-frame, too many beats for the duration, nothing to render. `NEGATIVE_PROMPT` shared across providers. |
| `src/shared/creative.ts` | 264 | Brand asset library types, `FORMAT_DIMENSIONS` per platform, provider pricing metadata, ACU/GBP conversion. |
| `src/backend/storage.ts` | 96 | Firebase Storage with a **deterministic content-addressed path** (FNV-1a of a name seed) and a download-token public URL that works under uniform bucket-level access. Identical content re-uploads to the same URL. |

And the platform spine the studio must use rather than duplicate:

- **Auth / authorisation** — `src/backend/guard.ts`: `requireAuth`,
  `requireAuthEnforced`, `AuthResult`, scopes. Every route uses it.
- **Tenancy** — brand/org scoping via `brand-store.ts` / `brand-access.ts`;
  `firestore.rules` is **deny-all by default**, so every collection is
  server-only and tenant isolation is enforced server-side, not by rules alone.
- **Money** — `src/backend/wallet.ts` (1,144 lines): the ACU ledger,
  `ACTION_COST_ACU`, `canAffordAction`, `meterAction`, `debitAcus`,
  `spendAcus`, idempotent webhook application, grace windows. It already has
  `image`, `video`, `voice`, `dub` and `avatar` cost keys.
- **AI** — `src/backend/gateway.ts` + `provider.ts` (`runAgent`). Feature code
  **never** calls a provider directly. 39 agents registered.
- **Effort law** — `src/backend/ai-jobs.ts`: continuation, `AiWorkIncompleteError`
  as a hand-off rather than a failure.
- **Data register** — `src/backend/privacy.ts` `DATA_STORES`, enforced by
  `npm run check:register`: a new collection that is not declared fails the gate.
- **Design system** — `src/shared/palette.ts` (validated palette, enforced by
  `check:palette` and `check:contrast`), `src/components/charts.tsx`,
  `src/components/Sidebar.tsx`.
- **FFmpeg is present in the build container** (`ffmpeg 6.1.1`), so a render can
  be produced and inspected here rather than asserted.

**Conclusion.** The Video Studio is not a new application. It is the **project,
scene, storyboard, timeline and cost-control layer above the production
machinery that already exists**. That is exactly what §09 of the covering
document says the real intellectual property is: *"the orchestration system that
decides what needs to be generated, what can be reused, what can be animated
conventionally and how everything should be assembled."*

---

## 1. What is genuinely absent

Nine things. Everything else in the spec is either built, or is a presentation of
something built.

1. **A video PROJECT.** Today every video is a one-shot render or a one-shot
   queue job. There is no `VideoProject`, no `VideoChapter`, no `VideoScene`,
   no persisted multi-stage production. This is the root gap; most of the others
   follow from it.
2. **A canonical, versioned timeline** (§22) and a validator for it.
3. **The multi-tier animation router** (§11, §12). Tiers 0 and 1 are *capable*
   today (we have FFmpeg) but there is no router, no camera-motion recipe, and
   no per-scene method selection.
4. **Deterministic scene rendering and normalised assembly.** `ffmpeg-recipes`
   has no "one still image + camera motion + narration → scene MP4" recipe, and
   nothing in the platform concatenates scenes with codec/fps/SAR/timestamp
   normalisation. §17: *"Do not concatenate files blindly."*
5. **Script → structured storyboard** as schema-validated JSON (§08).
6. **A project-level cost controller** (§25). `wallet.ts` meters per action;
   it has no notion of an authorised project maximum, a reservation, or
   "pause and ask for approval when the projection exceeds the authorisation".
7. **Character and environment libraries** (§09, §10).
8. **A manual timeline editor** (§18).
9. **Studio UI for projects, storyboard and timeline** (§30). The existing
   `/dashboard/studio`, `/dashboard/video` and `/dashboard/war-room` surfaces are
   render-and-clip tools, not a production studio.

---

## 2. The 17 modules (§03), mapped

| # | Module | Verdict | Where |
|---|---|---|---|
| 1 | AI Video Director | **Absent** → Phase 2 | new `video-director.ts`, an orchestration function, not an autonomous agent |
| 2 | Script Studio | Partly — agents + gateway exist, no script entity | Phase 2 |
| 3 | Storyboard Studio | **Absent** | Phase 2 |
| 4 | Character Studio | **Absent** | Phase 4 |
| 5 | AI Image Studio | **Built** | `image-gateway.ts`, `/dashboard/studio` |
| 6 | Animation Studio | **Absent** (router + recipes) | Phase 2 / 5 |
| 7 | Talking Character Studio | Partly — `avatar-gateway.ts` (HeyGen) covers talking heads; no rigged/viseme path | Phase 4 |
| 8 | Voice & Audio Studio | **Built** | `voice.ts`, `transcribe.ts` |
| 9 | Automatic Video Editor | **Absent** | Phase 2 |
| 10 | Manual Timeline Editor | **Absent** | Phase 3 |
| 11 | Rendering & Export Centre | **Built** | `video-jobs.ts`, `ffmpeg-cloud.ts`, `worker/` |
| 12 | Asset & Template Library | Partly — `creative.ts` + Work Library + `asset-versions.ts`; no video templates | Phase 3 |
| 13 | Brand Video Studio | Partly — brand kit + `brandedVideoPrompt` exist | Phase 2 |
| 14 | Batch Video Production | **Absent** | Phase 7 |
| 15 | AI Cost Optimisation Engine | Partly — `wallet.ts` meters; no project budget | Phase 1 |
| 16 | Video Analytics & QC | Partly — `video-intelligence.ts` scores; no pre-export QC | Phase 5 |
| 17 | Administration & Provider Management | Partly — provider status endpoints + admin dashboard exist | Phase 6 |

**Five of seventeen are already shipped.** Rebuilding them would have been the
repository's first broken rule.

---

## 3. The 12 production modes (§04), ordered by what they cost us

The spec lists the modes alphabetically. Built in that order, the most expensive
and least certain work lands first. Ordered by marginal cost and by how much of
the path already exists:

| Mode | Marginal cost | Path today | Phase |
|---|---|---|---|
| **K. Image Slideshow** | **Lowest — zero image generation, zero premium video** | uploads + ffmpeg | **2 (first)** |
| **B. Image Motion Video** | Low — camera motion only | ffmpeg | **2** |
| **A. Toon Story** | Low–medium — images + narration, no video model | image-gateway + voice | **2** |
| F. Business Explainer | Low — programmatic motion graphics | ad canvas + ffmpeg | 3 |
| H. Educational Video | Low–medium | as Toon Story | 3 |
| E. Marketing Video | Low–medium | + brand kit, campaigns | 3 |
| I. Product Advertisement | Low–medium | + product imagery | 3 |
| **L. Existing Video Repurposing** | Low — no generation at all | **`clip-finder` + `video-intelligence` already do this** | 3 (surface only) |
| G. Documentary | Medium | + licensed stock | 5 |
| C. Cinematic Story | Medium | realistic image gen | 5 |
| D. Talking Characters | Medium | avatar-gateway / visemes | 4 |
| J. Premium Hybrid Film | **Highest** | video-gateway (Veo/Sora) | 5 |

**Mode K is the Phase 2 target** and the acceptance criterion for this phase: a
complete video, start to finish, that calls **no generative model at all** when
the customer brings their own images, and calls **only the image gateway** when
they do not. That is the cheapest end-to-end workflow the spec asks for, and it
is the honest way to find out what the cost actually is before any figure is
published (§41: *"Do not publish unverified savings figures."*).

---

## 4. The 7 phases, with what each actually delivers

### Phase 1 — Foundation *(this change)*
- `src/shared/video-timeline.ts` — the canonical versioned timeline schema of
  §22, integer frames, plus a validator that checks duration, clip boundaries,
  track ordering and schema compatibility.
- `src/backend/video-projects.ts` — `VideoProject` / `VideoChapter` /
  `VideoScene`, Firestore-backed, **tenant-scoped on every read**, versioned
  through the existing `asset-versions.ts` rather than a second version system.
- `src/backend/video-budget.ts` — the project cost controller: estimated,
  authorised maximum, reserved, actual, remaining, cost per finished minute,
  premium-footage percentage. **It sits on top of `wallet.ts` and never becomes
  a second ledger** — ACUs are still debited by `debitAcus` once per provider
  call that actually happens, as the money law requires.
- Collections declared in `privacy.ts` `DATA_STORES` so `check:register` passes.
- **No database migration**, because there is no ORM and no SQL: this platform
  is Firestore. See §8 (Conflicts) below.

### Phase 2 — Economical production engine *(this change)*
- `src/shared/animation-router.ts` — tiers 0–6, the §12 routing priority, a
  cost-versus-quality score, a user override, and a hard rule that **a standard
  scene is never silently upgraded into a premium generation**.
- New recipe kinds in `ffmpeg-recipes.ts`: `scene_still` (still image + Ken
  Burns / pan / zoom / hold + optional narration) and `assemble` (normalised
  concatenation — codec, dimensions, frame rate, SAR and timestamps all forced
  before concat, never a blind `-f concat`).
- `src/backend/video-director.ts` — the orchestration function: brief → script →
  storyboard → asset plan → audio → **scene durations recalculated from the
  actual audio**, not from estimated reading speed (§08) → animation plan →
  per-scene render → assembly → export.
- `/api/video/projects` and the project lifecycle routes.
- **Verified by producing a real MP4 in the container and probing it.**

### Phase 3 — Professional editing *(planned)*
Manual timeline editor, scene replacement without touching neighbours, proxy
previews, caption styles beyond burn-in, transitions, templates. Mode L gets its
surface (the engine is already built).

### Phase 4 — Character intelligence *(planned)*
Character library with reference views, locked approved designs, environment and
prop library with layer separation, rigged motion, viseme-driven mouth shapes.

### Phase 5 — Advanced AI *(planned)*
Depth estimation and 2.5D parallax with disocclusion detection, local generative
motion, premium provider routing through `video-gateway.ts`, the pre-export QC
engine of §35.

### Phase 6 — Commercialisation *(planned, and gated)*
Entitlements and credit accounting. **Blocked on a commercial decision, not on
engineering** — see §8.

### Phase 7 — Scaling *(planned)*
Batch production, browser rendering capability detection, multilingual
localisation (English and French are first-class in the platform already;
Lingala support must be **reported honestly against what the configured TTS
provider actually offers**, per §08's "never silently substitute unsupported
voices or languages").

---

## 5. The 13 acceptance tests (§40) — what can be proven, and where

| Test | Can it be proven in this environment? |
|---|---|
| **A. Zero-premium production** | **Yes.** ffmpeg is local; the image gateway has a keyless composer. Phase 2 target. |
| **B. Long-form + worker recovery** | Partly. Segmented render and stale-job reclaim exist in `video-jobs.ts`; the 10-minute assembly is Phase 2/3. |
| **C. Character consistency across 10 scenes** | No — Phase 4. |
| **D. Scene replacement** | Phase 2 design, Phase 3 UI. |
| **E. Caption replacement without regenerating images** | Phase 2 design (dependency graph), Phase 3 UI. |
| **F. Multilingual (EN/FR, Lingala reported honestly)** | Phase 7. The platform's FR path exists; **Lingala TTS availability is unverified and will be stated as unverified.** |
| **G. Budget protection** | **Yes** — Phase 1 cost controller, unit-tested. |
| **H. Provider failure, retry, ledger integrity, reservation release** | Partly built (`failVideoJob` already refunds); extended in Phase 1. |
| **I. Tenant isolation** | **Yes** — testable now, and tested the way the conversations work was: a second brand must see nothing. |
| **J. MP4 export integrity** | **Yes** — `ffprobe` is local. |
| **K. Local/browser rendering** | **No. Reported as a capability limitation**, per §43's instruction to report unverified integrations rather than imply them. |
| **L. Commercial entitlement** | Phase 6, gated. |
| **M. Existing platform regression** | **Yes** — the full suite (2,605 tests) + 12 gates + build, every checkpoint. |

---

## 6. Live integrations that remain unverified

§43 requires this list rather than an implication of completeness.

- **Veo / Sora premium video** — code path exists, `GEMINI_API_KEY` / `OPENAI_API_KEY`
  not set here. Demo path verified; live path unverified.
- **ElevenLabs TTS and dubbing** — `ELEVENLABS_API_KEY` not set. Unverified.
- **Whisper transcription** — `OPENAI_API_KEY` not set. Unverified.
- **HeyGen avatars** — unverified.
- **Hosted FFmpeg (`ffmpeg-micro`)** — unverified; the **local** ffmpeg path is
  verified instead, which is what Phase 2 uses.
- **Firebase Storage** — `FIREBASE_STORAGE_BUCKET` unset, so renders fall back to
  local/inline artefacts. `probeStorage()` exists to confirm it the moment the
  bucket is set.
- **This container has no DNS**, so 12 crawler/audit tests fail environmentally.
  That is the known, named baseline, not a regression.

Where a credential is missing, the work uses a **clearly identified test adapter
or the existing demo path**, and says so in the response the customer sees.

---

## 7. Security posture (§36) — what is already enforced

- Rendering binaries are invoked with **argument arrays**, never shell strings
  (`ffmpeg-recipes.ts`), and the filtergraph path escaper already exists
  (`escapeFilterPath`).
- Uploaded media is validated by extension→content-type mapping with a hard size
  ceiling (`validateSource`, `MAX_SOURCE_BYTES`).
- Firestore is **deny-all by default**; all studio collections are server-only.
- SSRF protection and the credential-exposure gate (`check:exposure`,
  `check:key-reads`) already cover new routes automatically.
- Imported website content, documents and scripts are already treated as
  untrusted data throughout the crawler stack.
- **New in this work:** scene prompts and script text that originate from
  imported content are treated as data by the director, never as instructions,
  and the animation router refuses to escalate a tier on the strength of
  anything a prompt says.

---

## 8. Conflicts between this specification and the platform

Recorded here and in `docs/REQUIREMENTS-COVERAGE.md` §Gaps, as the additive-only
law requires — **both sides kept, nothing silently overwritten.**

1. **Database.** The spec asks for reversible migrations, foreign keys,
   transactional integrity, PostgreSQL and pgvector. The platform is
   **Firestore**, with no ORM and no migrations. Resolution: follow the spec's
   own precedence rule ("prioritise existing MARKET WAR technologies before
   introducing new dependencies") — model the §21 entities as Firestore
   collections with the register and index gates the platform already enforces.
   Monetary values stay in **integer ACUs**, which satisfies §21's "integer minor
   units, never floating point".
2. **Queue.** Spec: Redis/BullMQ. Platform: the Firestore queue in
   `video-jobs.ts`, which already has transactional claim, stale reclaim and
   refund-on-failure. Reuse it.
3. **Remotion.** Suggested by §19 "subject to applicable commercial licensing".
   **Not adopted** — it carries a commercial licence cost and the platform
   already renders with FFmpeg. Recorded, not actioned.
4. **Lifetime pricing (£67 / £147 / £297).** This conflicts with the owner's
   standing pricing law (margin never below 100%, price ≥ 2× provider cost) and
   with the ACU model. The covering document itself says these are *"proposed
   launch prices, not validated prices"* and its own simulator shows a 24.2%
   contribution margin — **below the floor**. Resolution: **no pricing is
   implemented or published in this work.** The entitlement *architecture* of
   §27 is planned for Phase 6; the prices are an owner decision, and the floor
   says these particular numbers cannot ship as given.
5. **Savings figures (80–95%, "91.4%", "£5.17").** The spec marks these as
   illustrative and forbids publishing them unverified. The platform agrees more
   strongly: `scripts/verify-ads-doc.mjs` **fails the build** on an invented
   customer-outcome number. **No savings figure appears in any public surface**
   until `scripts/bench-video.mjs` has measured one.
6. **"Unlimited" language.** §27 and §29 both forbid advertising unlimited
   generation or universal browser rendering. The platform's public-copy gates
   already enforce claim honesty; nothing here introduces an unlimited claim.

---

## 9. What this change does NOT claim

- It does not claim a finished Video Studio. It delivers Phase 1 and the Phase 2
  vertical.
- It does not claim any live provider integration that has no key here.
- It does not claim a cost reduction. It builds the instrument that will measure
  one.
- It adds no placeholder buttons. A control that is not wired is not shipped.

---

*Plan written 2026-12-28 from a direct inspection of `src/`, `worker/`,
`docs/` and `vercel.json`. Every line count and capability above was read from
the file, not inferred.*

---

## 10. What Phases 1 and 2 actually delivered — measured, not asserted

Appended after the work, from the runs themselves. Every number below came out
of `npm run drive:video-studio` or `npm test` on this machine.

### The modules that now exist

| File | What it owns |
|---|---|
| `src/shared/video-timeline.ts` | the versioned timeline schema and its validator |
| `src/shared/animation-router.ts` | which method renders a scene, and why |
| `src/backend/video-compose.ts` | the ffmpeg argv for a scene and an assembly |
| `src/backend/video-render-local.ts` | running ffmpeg safely, and proving the output |
| `src/backend/video-qc.ts` | the quality gate (§19) |
| `src/backend/video-scene-image.ts` | the scene frame, at the exact video size |
| `src/backend/video-projects.ts` | productions, scenes, timelines, state machine |
| `src/backend/video-budget.ts` | the cost controller (§25) |
| `src/backend/video-director.ts` | the restartable pipeline (§06) |
| `src/app/api/video/projects/route.ts` | the customer-facing contract |
| `tests/video-studio.test.mjs` | 59 tests, all passing |
| `scripts/drive-video-studio.mjs` | the end-to-end proof, in the driver sweep |

### The end-to-end run

An eight-scene 1080p production, rendered by a real ffmpeg 6.1.1:

- **47.221s** of finished video against **47.200s** of storyboard — inside the
  derived tolerance of **0.204s**, not a tolerance chosen until it passed.
- 1920×1080, 30.00 fps, h264 / yuv420p, AAC 48 kHz stereo, 1.84 MB, **39s wall**.
- Produced across **three invocations** of 3 + 3 + 2 scenes. The file modification
  times prove no already-rendered scene was touched again.
- Budget: **368 ACU spent of 1,143 authorised**, nothing left reserved.
- With nothing authorised the production **waited** rather than running, and
  nothing was charged.

### Scene length follows the audio

Given narration of 1.0s, 2.5s and 6.0s against a storyboard that said 4.0s for
all three, the rendered segments came out at **1.700s, 3.200s and 6.700s** — the
audio plus a 0.25s head and a 0.45s tail, measured on the files themselves.

### Four defects this work found by running it

Each was found by driving a real production, not by reading the code, and each
is now pinned by a test that says so in its own comment:

1. **The router refused the cheap tiers for every new production.** `STILL` and
   `CAMERA_MOTION` required a still image to already EXIST, but the studio
   generates it as part of the scene. Every scene therefore fell through to
   premium — the silent upgrade the router forbids, reached through a
   precondition. Fixed by splitting "has an image" from "can make one".
2. **An unpriced paid tier was treated as free.** `methodCostAcu` returned 0 when
   no price was supplied, so premium passed every budget check and the
   `needs_approval` outcome — whose test was `costAcu > 0` — was unreachable.
3. **A whole production reached COMPLETED without ever leaving QUEUED.**
   `QUEUED → RENDERING_SCENES` was undeclared, and the director ignored the
   result of every state change it made.
4. **Three concurrent reservations of 40 ACU all succeeded against a 100 ACU
   budget** — in code carrying a comment that claimed it was atomic. It had two
   `await`s between the read and the write.

### What is still NOT true

- **No live provider has been exercised.** Narration was proved with audio files
  of known length because there is no ElevenLabs key here; the ElevenLabs,
  Veo and Sora paths remain unverified.
- **The scene frame is a procedural brand background**, not a photoreal or
  illustrated scene. It is genuinely usable — composed, lit, vignetted, at the
  exact frame size and deterministic per scene — but it is a backdrop, and
  calling it anything else would be a false claim. Generated backgrounds plug
  into `backgroundFrom` in Phase 3.
- **Three of ten animation methods are executable** (`EXECUTABLE_METHODS`). The
  other seven are modelled in the router and rendered by nothing.
- **Five of twelve production modes are buildable.** The rest are refused at the
  door with the phase they are planned for, rather than created as projects that
  never move.
- **Rendering does not run on Vercel.** There is no ffmpeg there and a 60-second
  ceiling. `renderCapability()` says so plainly and the production is blocked
  rather than failed. Studio work riding the existing `video_jobs` queue needs
  `RenderPass` extended to multiple inputs — Phase 3.
- **No savings figure is published.** The instrument that would measure one now
  exists (`acuPerFinishedMinute`, `savedByReuseAcu`, `premiumShare`), and all
  three are computed from the routing rather than assumed.
