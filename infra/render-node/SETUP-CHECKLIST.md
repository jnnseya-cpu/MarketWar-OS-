# Render node — setup checklist

Tick these in order. Each step has a way to tell whether it worked, because
"configured" and "working" are different claims and this platform has been
burned by confusing them.

---

## 1. Generate the shared secret

```bash
openssl rand -hex 32
```

- [ ] Set it as `VIDEO_WORKER_SECRET` on **Vercel** (the web app).
- [ ] Set the **same value** as `VIDEO_WORKER_SECRET` on the worker.

A mismatch shows up as `401` on every claim. The worker logs the failure and
backs off; it never prints the secret.

**Check:** `GET /api/health/video-studio` (platform admin) now reports
`worker.configured: true`. That is all it proves — somebody typed it.

---

## 2. Give the worker the Firebase service account

The same one the web app uses. A studio production reads and writes its project
in Firestore.

- [ ] `FIREBASE_PROJECT_ID`
- [ ] `FIREBASE_CLIENT_EMAIL`
- [ ] `FIREBASE_PRIVATE_KEY` (keep the `\n` escapes intact)
- [ ] `FIREBASE_STORAGE_BUCKET`

**`FIREBASE_STORAGE_BUCKET` is not optional.** Without it the worker renders the
whole video and then fails the job with a message naming this variable. That is
the correct behaviour — it will not report a success it cannot deliver — but it
means a missing bucket costs a full render before you find out.

**Check:** the bucket exists and the service account can write to it.

---

## 3. Choose where the worker runs

Three hosts, one `worker.mjs`. Pick by volume, not by ambition.

### 3a. GitHub Actions — no server, no bill, start here  ⭐

The worker already supports `WORKER_EXIT_WHEN_IDLE`: claim what is queued, finish
it, exit. A GitHub-hosted runner is a machine with Node and FFmpeg on it for the
length of a job, which is exactly and only what that needs.
`.github/workflows/render.yml` is committed and does this every 10 minutes.

- [ ] Add these as **repository secrets** (Settings → Secrets and variables →
      Actions). The workflow skips quietly and exits 0 until they are all set, so
      nothing goes red while you are part-way through:
      `MW_API_BASE` (e.g. `https://www.marketwaros.com`), `VIDEO_WORKER_SECRET`,
      `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`,
      `FIREBASE_STORAGE_BUCKET`.
- [ ] Run it by hand once: **Actions → Render queue → Run workflow**.

**Check:** the log ends `queue empty after 0 job(s) — exiting.` Measured locally
against a stand-in queue, that path takes **0.5s and exits 0** — an empty run
costs the checkout and the install, not the job budget.

**What you are accepting.** A production waits for the next run rather than
starting at once, so the studio says *queued*, which is true. GitHub disables
scheduled workflows in a repository with no activity for 60 days — a push
re-enables them. And a render is public-runner CPU: fine for the first
customers, not a volume answer.

### 3b. Any machine with Node and FFmpeg

A £5 VPS, a spare Mac, a Raspberry Pi. There is nothing GCP-specific in the
worker.

- [ ] `npm ci` at the repository root, then
      `node --import tsx infra/render-node/worker.mjs` with the variables above.
- [ ] Leave `WORKER_EXIT_WHEN_IDLE` unset for a long-running service.

### 3c. Cloud Run Job — when volume justifies paying for it

- [ ] Build from the **repository root** (the image ships the app):
      `gcloud builds submit --tag gcr.io/$PROJECT/mw-render-node -f infra/render-node/Dockerfile .`
- [ ] Deploy as a Cloud Run **Job**, 2 vCPU / 2 GiB, task timeout 3600s,
      `--max-retries 1` (the queue owns retrying — see README).
- [ ] Set `WORKER_EXIT_WHEN_IDLE=1`.
- [ ] Create a Cloud Scheduler trigger, every 5 minutes.

**Check:** run the job once by hand. The log should end with
`queue empty after 0 job(s) — exiting.`

---

## 4. Prove it can finish a video

This is the only step that proves anything. Everything above proves
configuration.

- [ ] In the Video Studio, create a short production (3 scenes, 1080p).
- [ ] Authorise its budget and press Produce.
- [ ] The page should say **queued**, not blocked.
- [ ] Wait one scheduling interval.

**Check:** `GET /api/health/video-studio` reports
`worker.provenByCompletedWork: true` and `worker.lastCompletedAt` is set, and the
render blocker is gone from `blockers`.

**Until a job has actually COMPLETED, the blocker stays.** A set secret and a
claimed job are not enough, by design: this endpoint exists because those two
were being mistaken for a working renderer.

---

## 5. Watch the first week

- [ ] `worker.oldestQueuedAt` creeping upwards means nothing is draining the
      queue — check the scheduler and the job's logs.
- [ ] `worker.queued` consistently above a handful means the interval is too
      long, or one container is not enough. Add containers, never concurrency.
- [ ] A production stuck in `queued` with `waitingFor` set is **waiting for
      ACUs**, not broken. It continues on a top-up and has spent no attempt.

---

## What this does not change

- Zero-config demo mode keeps working: without a worker the studio still plans,
  prices, storyboards and authorises, and says plainly where it stops.
- `FFMPEG_CLOUD_API_KEY` does **not** substitute for this. Every camera move is
  an FFmpeg `filter_complex`, which the hosted service cannot run.
