# The render host — what to build, what it costs, and what already exists

**Written after inspecting the repository and measuring the work, not from a
template.** Every number below was produced on this build container; none is
estimated. Where something is not measured it says so.

The question this answers: *the live site cannot finish a video — what is the
smallest honest thing that makes it able to?*

---

## 0. The finding that changes the shape of this plan

**Most of it already exists.** `src/backend/video-jobs.ts` opens with:

> Vercel functions cannot do it: ~60s ceiling, read-only filesystem, small
> request bodies, no persistent process. So the app does NOT process video — it
> ENQUEUES the work here, and a separate FFmpeg worker (worker/, deployable to
> Cloud Run / Fly.io / Railway) claims jobs, renders, uploads to Storage and
> writes the result back.

That worker was designed, the queue it drains was built, and the protocol it
speaks is live in `/api/video/jobs`:

| Piece | State | Where |
|---|---|---|
| Crash-safe claim/lease queue, atomic in a Firestore transaction | **Built** | `video-jobs.ts` → `claimNextJob` |
| Stale-job reclaim, so a worker dying mid-render loses nothing | **Built** | `STALE_AFTER` + `claimNextJob` |
| Worker protocol: `claim` / `progress` / `complete` / `fail` | **Built** | `/api/video/jobs` |
| Worker authentication (`x-worker-secret` = `VIDEO_WORKER_SECRET`) | **Built** | `workerAuthorised()` |
| Charge on enqueue, refund on failure | **Built** | `spendAcus` / `creditAcus` |
| Upload the finished file to Storage | **Built** | `storage.ts` → `uploadPublicMedia` |
| Infrastructure-as-a-directory precedent | **Built** | `infra/sending-node/` |
| The worker container itself | **Built** | `infra/render-node/` |
| Studio work expressed as jobs this queue can carry | **Built** | `enqueueStudioProduction` + `studio_production` |
| Waiting for ACUs without burning an attempt | **Built** | `waitVideoJob` + the `wait` action |
| The three-way capability answer | **Built** | `renderCapability().via` |
| The health endpoint's worker section | **Built** | `/api/health/video-studio` |

So this is not "build a render host". It is **build the container that drains a
queue that already exists, and teach the studio to put work on it.**

One correction to the record while we are here: that same comment says the
worker lives in `worker/`. **There is no `worker/` directory and there never
was.** The capability message that pointed customers at `infra/worker/` was
fixed in §207; this plan is what would make such a directory real.

---

## 1. What the host actually has to do — measured

Eight-scene and three-scene productions, 30fps, rendered on this container
(ffmpeg 6.1.1, ~2.8 cores in use). **CPU time, not wall time** — the distinction
is the whole of §3.

| Quality | CPU-s per finished second | CPU-s per finished **minute** | Peak ffmpeg RSS | Scratch disk / finished min | Output / finished min |
|---|---|---|---|---|---|
| 720p | 1.13 | **68** | 240 MB | 6 MB | 1.0 MB |
| 1080p | 2.04 | **122** | 425 MB | 12 MB | 2.5 MB |
| 1440p | 3.49 | **209** | 740 MB | 19 MB | 4.7 MB |
| 2160p | 8.83 | **530** | 1,577 MB | 40 MB | 11.7 MB |

Three things fall out of this table immediately:

- **Disk is a non-issue.** A ten-minute 4K production needs ~400 MB of scratch.
  Any container default covers it. Do not pay for a volume.
- **Memory is the sizing constraint at 4K, not CPU.** 1.58 GB peak for one
  ffmpeg process means a 2 GB container cannot safely render 2160p, and two
  concurrent 4K renders need 4 GB. **720p and 1080p fit comfortably in 1 GB.**
- **Wall time is roughly 0.4–0.8× realtime on ~2.8 cores**, so a 60-second
  1080p video finishes in about 45 seconds of wall clock. That is *well* past
  Vercel's ~60s ceiling once you add a few scenes, which is why this exists.

---

## 2. Recommended shape

**One container image, scaled to zero, draining the existing queue.**

```
Vercel (web)                     Container host (render)
──────────────                   ───────────────────────
POST /api/video/projects         loop:
  action=produce          ──┐      POST /api/video/jobs {action:"claim"}
  enqueues a job            │        → a job, or nothing
                            │      render with ffmpeg
Firestore queue  ◄──────────┘      POST {action:"progress"}
  (already built)                  upload to Storage
                                   POST {action:"complete", outputUrls}
```

**Pick Cloud Run — as a JOB, not a service.** The platform is already
Firebase-backed, so Cloud Run shares the project, the service account and the
Storage bucket with no new identity to manage.

> **CORRECTION, found while building this.** The first version of this plan said
> "a service that scales to zero so an idle studio costs nothing". **Those two
> things contradict each other.** A pull-based worker claims work from a queue;
> with no instance running, nothing claims it, so the work sits there — which is
> precisely the job the worker was supposed to be doing. A scale-to-zero service
> and a queue-draining worker cannot both be true.
>
> The honest shape is a **Cloud Run Job on a schedule**: it starts, drains
> everything waiting, and exits. That really does cost nothing while idle. The
> price is up to one scheduling interval of latency before a production starts,
> which against a render that takes minutes is not worth paying to avoid. The
> worker ships with `WORKER_EXIT_WHEN_IDLE` so one image serves both shapes, and
> `infra/render-node/README.md` states the trade.

| | Cloud Run | Fly.io | Railway |
|---|---|---|---|
| Shares the existing Firebase project/IAM | **Yes** | No | No |
| Scales to zero | Yes | Yes | No (always-on) |
| Billing unit | vCPU-s + GiB-s | Billed VM | Billed VM |
| Fit for bursty, idle-most-of-the-time render work | **Best** | Good | Poor |

Suggested starting configuration: **2 vCPU, 2 GiB, concurrency 1, min
instances 0, max 3, timeout 3600s.** Concurrency 1 because ffmpeg already uses
every core it is given — two renders on one instance halve each other's speed
and double the memory, achieving nothing. Raise memory to 4 GiB only when 2160p
is actually offered to customers.

---

## 3. The money defect this exercise uncovered, now fixed

Sizing the host meant measuring CPU, and measuring CPU showed the price was
wrong.

`RENDER_REALTIME_FACTOR` was a single `0.35` for every quality. Its own comment
described it as *"how much CPU a scene render burns"* — but the evidence quoted
beneath it (*"1080p scene renders complete in roughly a fifth of real time"*)
was a **wall-clock** observation on a box using about 2.8 cores. A value
measured one way and spent another: this repository's oldest defect wearing
another hat, and this time it was sitting on the price.

At £0.03 per processing minute, with rendering billed as machine time:

| Quality | Priced as | Real cost | Verdict |
|---|---|---|---|
| 1080p | 0.35 CPU-min/min → ~£0.011 | 2.04 → ~£0.061 | charged **less than cost** |
| 2160p | 0.35 CPU-min/min → ~£0.011 | 8.83 → ~£0.265 | under-priced **25×** |

That breaches the owner's pricing law — margin never below 100% — on every
render, worst on the ones a customer is proudest of.

**Fixed in this change.** `RENDER_CPU_FACTOR` is now per quality, derived from
the measurements in §1 and rounded up (the old comment's rule was right: never
price from the fastest case). The quality is threaded through
`costInputFor` → `estimateScene` → `estimateProduction` and the `plan` route, so
the number shown before authorisation is the number charged. A missing quality
costs the **default**, never the cheapest — an unfilled field must not quietly
buy a discount. Prices for 60 seconds of video now read:

```
720p     50 ACU     1080p    74 ACU     1440p   108 ACU     2160p   236 ACU
```

Three tests pin it, including that 4K must price above 3× 1080p.

---

## 4. What the host will cost to run

Cloud Run bills vCPU-seconds and GiB-seconds. Using the measured CPU from §1 and
Cloud Run's published rates at the time of writing (**confirm before relying on
these — they are a vendor's list price, not something this repository can
measure**):

| Workload | CPU-min | Rough machine cost | Charged (ACU → £) | Margin |
|---|---|---|---|---|
| 1 min @ 1080p | 2.0 | ~£0.006 | 74 ACU ≈ £0.74 | comfortable |
| 1 min @ 2160p | 8.8 | ~£0.027 | 236 ACU ≈ £2.36 | comfortable |
| 100 min/month @ 1080p | 200 | ~£0.60 | — | — |

**The headline: the render host is cheap.** At a hundred finished minutes a
month the machine bill is under a pound, because it is idle almost all the time
and scales to zero. The reason to be careful about the factor in §3 is not this
bill — it is that `RENDER_COST_PER_MIN_GBP` feeds the customer's price, and a
wrong cost basis there is wrong in every direction at once.

---

## 5. The work, in order — **ALL FIVE STEPS ARE NOW BUILT**

Each step left the platform working. None was a big-bang. What follows is what
was planned; everything in it exists, is driven by `npm run drive:render-node`,
and is covered by tests. Four defects found while building are recorded in
`docs/REQUIREMENTS-COVERAGE.md` §209.

**Step 1 — ✅ `infra/render-node/`, mirroring `infra/sending-node/`.**
A Dockerfile on a small Node base with ffmpeg installed, a `README.md`, a
`SETUP-CHECKLIST.md`, and a `docker-compose.yml` for running it locally. Nothing
clever: the existing sending node is the template and it is a good one.

**Step 2 — ✅ the drain loop.**
Claim, render, report progress, upload, complete; on any throw, `fail` so the
existing refund path runs. It already has a server to talk to, a secret to
authenticate with, and a protocol to speak. The one genuinely new decision is
*how it gets the scene definitions* — see Step 3.

**Step 3 — ✅ teach the studio to enqueue, which was the only real design work.**
`RenderPass` is single-input; a production is many scenes plus an assembly.
Two options, and the second is better:

- *Option A — many jobs.* One job per scene plus one assembly job. Reuses the
  queue exactly as it is, but needs job dependencies, which the queue does not
  have. **Rejected: it adds a scheduler.**
- *Option B — one job carrying the project id.* A new `VideoJobKind` of
  `"studio_production"` whose payload is just `{ projectId, brandId }`. The
  worker calls `produce()` — the same function, unchanged, which is already
  restartable and already renders in passes — and reports progress per scene.
  **Chosen and built.** The director's existing pass/hand-off design means a long
  production works without any new orchestration, and `WORKER_MAX_PASSES` became
  a worker-side tuning knob rather than a protocol concern.

Option B means the worker needs the backend modules, so the image ships the app
rather than a standalone script. That is a feature: one codebase, one set of
tests, and `produce()` cannot drift from what the tests exercise.

**Step 4 — ✅ the studio page stops saying "cannot render here".**
`renderCapability()` gains a third answer between *yes* and *no*: **"not here,
but a worker is connected"**, shown when `VIDEO_WORKER_SECRET` is set and a
worker has claimed a job recently. The Produce button then enqueues and the page
polls, exactly as the existing Render Farm does.

**Step 5 — ✅ prove it, then delete the blocker.** Proven to the end: `npm run
drive:render-node` now renders, **uploads** and completes a job against a
stand-in Storage that validates crc32c exactly as Google's does, and
`check:render-node` is a CI gate that fails if the worker ever imports something
the image does not contain.
`GET /api/health/video-studio` (built in §207) gains a `worker` section: last
claim time, jobs in queue, oldest queued age. The `blockers` array loses its
ffmpeg entry only when a worker has actually completed a job — **not** when the
secret is merely set. A capability is proved by work done, never by
configuration present; that is the defect class this whole file exists to avoid.

---

## 6. What this plan deliberately does not do

- **It does not use `FFMPEG_CLOUD_API_KEY`.** The hosted service cannot run
  `filter_complex` (`hostedApiUnsupportedReason` has always said so) and every
  camera move the studio makes is one. That key cannot carry this work, and §207
  corrected the endpoint that implied it could.
- **It does not add a second queue.** The one in `video-jobs.ts` is crash-safe,
  atomic and already paid for in design effort. One source of truth per concept.
- **It does not put a GPU anywhere.** Nothing the studio renders today is
  GPU-bound: these are 2D composites and camera moves over still frames, and the
  measured CPU cost is small. A GPU becomes a question when generated footage
  arrives, not before.
- **It does not promise a date.** Steps 1, 2 and 4 are small and well-bounded.
  Step 3 is one real design decision with a recommendation attached.

---

## 7. The one thing to decide before any of it

**Whether 2160p should be offered at all in the first release.**

It is the only quality that changes the container's shape — 1.58 GB peak RSS
forces 4 GiB instances where everything else fits in 1–2 GiB, and it costs 4.3×
the CPU of 1080p. Capping the studio at 1440p until there is demand makes the
host cheaper, smaller and simpler, and 1440p is already sharper than anything
that will be watched on a phone.

That is a product call, not an engineering one, which is why it is the last line
rather than a decision made quietly in a config file.
