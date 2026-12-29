# MarketWar OS — render node

The container that finishes videos.

Vercel cannot: a ~60s function ceiling, a read-only filesystem and no persistent
process. So the web app **enqueues** render work, and this container claims it,
renders it with FFmpeg, uploads the result and reports back.

It is not a new system. The queue, the lease, the retry, the refund and the
worker protocol have been in `src/backend/video-jobs.ts` and
`src/app/api/video/jobs/route.ts` since the Render Farm was built. This directory
is the piece that was missing: something to drain them.

---

## What it does

```
Vercel (web)                      This container
──────────────                    ──────────────
POST /api/video/projects          loop:
  action=produce            ──┐     claim  →  a job, or nothing
  enqueues a job              │     render with ffmpeg
                              │     progress  →  n%
Firestore queue  ◄────────────┘     upload to Firebase Storage
  (already built)                   complete  →  the output URL
```

Two kinds of work arrive, and the difference is the whole design:

| | Recipe job (`trim`, `clips`, `captions_burn`, …) | Studio production |
|---|---|---|
| Arrives with | `passes`: FFmpeg argument arrays | `passes: null`, `mode: "studio"` |
| This container | runs the arguments it is given | calls `produce()`, the director |
| Knows what a trim is | **No** — and deliberately so | n/a |
| Fixing the crop maths | ships without rebuilding the image | n/a |
| Charged | at enqueue, by the queue | **per scene, as it renders** |

A studio production is billed by the studio's own cost controller, never by the
queue. `JOB_COST_ACU.studio_production` is `0` for that reason and a test pins
it: charging at both doors would bill one video twice.

---

## Two shapes, and the trade between them

**A pull-based worker and a scale-to-zero *service* contradict each other.** With
no instance running, nothing claims the queue — so the work sits there, which is
the job the worker was supposed to be doing. Pick deliberately:

### A. Scheduled job — recommended

```
WORKER_EXIT_WHEN_IDLE=1
```

Starts, renders everything waiting, exits `0`. Cloud Run **Job** + Cloud
Scheduler every few minutes.

- **Costs nothing while idle.** Genuinely scales to zero.
- **Latency:** up to one scheduling interval before a production starts.
  Against a render that takes minutes, that is not worth paying to avoid.

### B. Long-running service

Leave `WORKER_EXIT_WHEN_IDLE` unset. Polls forever.

- **Starts instantly** when work is queued.
- **Billed continuously**, idle or not (Cloud Run needs
  `--no-cpu-throttling` and a min instance, so there is no idle discount).

Start with A. Move to B only if customers complain about the wait, which they
will not at a few minutes against a multi-minute render.

---

## Sizing it — measured, not guessed

CPU-seconds per finished **minute** of 30fps video, measured on the build
container with ffmpeg 6.1.1:

| Quality | CPU-s / finished min | Peak ffmpeg RSS | Scratch / min | Output / min |
|---|---|---|---|---|
| 720p | 68 | 240 MB | 6 MB | 1.0 MB |
| 1080p | 122 | 425 MB | 12 MB | 2.5 MB |
| 1440p | 209 | 740 MB | 19 MB | 4.7 MB |
| 2160p | 530 | 1,577 MB | 40 MB | 11.7 MB |

Three conclusions:

- **Disk is a non-issue.** A ten-minute 4K production needs ~400 MB of scratch.
  Do not pay for a volume.
- **Memory is the constraint at 4K, not CPU.** 1.58 GB peak means a 2 GiB
  container cannot safely render 2160p. Everything up to 1440p fits in 2 GiB.
- **Concurrency 1.** FFmpeg already uses every core it is given; two renders on
  one instance halve each other's speed and double the memory for nothing.

**Start at 2 vCPU / 2 GiB, concurrency 1.** Raise to 4 GiB only when 2160p is
actually offered to customers.

---

## Deploy

### Cloud Run Job (shape A)

```bash
PROJECT=your-gcp-project
REGION=europe-west2

# Build. Run from the REPOSITORY ROOT: the image ships the app.
gcloud builds submit --tag "gcr.io/$PROJECT/mw-render-node" -f infra/render-node/Dockerfile .

gcloud run jobs create mw-render-node \
  --image "gcr.io/$PROJECT/mw-render-node" \
  --region "$REGION" \
  --cpu 2 --memory 2Gi \
  --task-timeout 3600 \
  --max-retries 1 \
  --set-env-vars "MW_API_BASE=https://www.marketwaros.com,WORKER_EXIT_WHEN_IDLE=1" \
  --set-secrets "VIDEO_WORKER_SECRET=video-worker-secret:latest,FIREBASE_PRIVATE_KEY=firebase-private-key:latest"

# Drain the queue every five minutes.
gcloud scheduler jobs create http mw-render-node-tick \
  --location "$REGION" \
  --schedule "*/5 * * * *" \
  --uri "https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$PROJECT/jobs/mw-render-node:run" \
  --http-method POST \
  --oauth-service-account-email "scheduler@$PROJECT.iam.gserviceaccount.com"
```

`--max-retries 1`: the **queue** owns retrying, with a lease and an attempt
count. A platform that also retries would run one job twice.

### Docker Compose (local, or any VM)

```bash
cp infra/render-node/.env.example infra/render-node/.env   # then fill it in
docker compose -f infra/render-node/docker-compose.yml up --build
```

---

## Configuration

**Secrets go in a secret manager, never in the image, never in a URL.** The
worker secret travels in the `x-worker-secret` **header** and is never logged;
the driver asserts that no log line contains it.

| Variable | Required | What it does |
|---|---|---|
| `MW_API_BASE` | **yes** | The platform, e.g. `https://www.marketwaros.com`. The worker refuses to start without it. |
| `VIDEO_WORKER_SECRET` | **yes** | Must match the web app **exactly**. The worker refuses to start without it. |
| `FIREBASE_PROJECT_ID` / `FIREBASE_CLIENT_EMAIL` / `FIREBASE_PRIVATE_KEY` | **yes** | The same service account the web app uses. A studio production reads and writes the project in Firestore. |
| `FIREBASE_STORAGE_BUCKET` | **yes** | Where the finished file goes. Without it the worker renders, then fails the job saying exactly that — it never reports a success it cannot deliver. |
| `WORKER_EXIT_WHEN_IDLE` | no | `1` for shape A. Unset for shape B. |
| `WORKER_ID` | no | Appears in logs and in the job's claim. Defaults to a per-process id. |
| `WORKER_IDLE_MS` | no | Pause between empty claims. Default 5000. |
| `WORKER_IDLE_CLAIMS` | no | Empty claims before a job-mode worker exits. Default 2. |
| `WORKER_MAX_PASSES` | no | Director passes in one claim. Default 200. A ceiling on one claim, not on the work. |
| `FFMPEG_PATH` | no | Defaults to `ffmpeg` on `PATH`. |

### Why it needs the Firebase service account

Because it runs the **app**, not a reimplementation of it. A studio production is
rendered by the same `produce()` the test suite exercises — already restartable,
already billing per scene, already building a filtergraph per scene. A
standalone script would be a second definition of what a scene render is, and the
two would drift. The cost of that choice is this credential; the benefit is that
a render here and a render in the tests are the same code.

---

## Verify it

```bash
npm run drive:render-node
```

Starts the worker as a real process against a stand-in platform that speaks the
queue protocol, with **real ffmpeg**, and counts what it actually did. 40 checks
across eight sections, including the whole vertical:

> **§8 — claim → fetch → ffmpeg → upload → complete.** A real 3-second trim is
> rendered (45,979 bytes), uploaded through the real Firebase Admin SDK to a
> stand-in Google Cloud Storage that **validates the upload the way the real one
> does** — crc32c over the bytes, md5, the multipart envelope — and rolls the
> object back if any of it is wrong. The job then completes with a correctly
> formed Firebase download-token URL pointing at the object that was actually
> stored. It cannot be waved through: removing `alt=media` from that URL makes
> the section fail, which was verified by doing it.

Both storage cases are pinned. **§4** proves the no-bucket case: the worker
renders, then fails the job naming `FIREBASE_STORAGE_BUCKET`, because reporting
"rendered but nowhere to put it" is correct and a silent success would not be.

**What remains unverified, stated rather than glossed:** a real Google bucket,
its IAM, and whether the returned URL is publicly readable in the wild. A
stand-in proves our side of the contract — the right bytes, to the right path, a
correctly formed URL — not Google's. Step 4 of the checklist is what proves that.

And `check:render-node` (a gate, in CI) walks the worker's real transitive import
graph and fails if it reaches a file the image does not copy or a package that
`npm ci --omit=dev` would strip — the one class of defect that would otherwise
first appear inside a running container, on a paid production.

Once deployed, `GET /api/health/video-studio` reports the worker's real state:
whether one is configured, when it last claimed, when it last **completed**, and
how much is queued. Its render blocker clears only on a completed job — a
capability is proved by work done, never by configuration present.
