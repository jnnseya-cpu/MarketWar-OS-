# MarketWar OS — render node
#
# The container that finishes videos. Vercel cannot: a ~60s function ceiling, a
# read-only filesystem and no persistent process. This image has FFmpeg, a
# writable disk and as long as it needs.
#
# It ships the application rather than a standalone script, so the director that
# renders a production here is the SAME `produce()` the test suite exercises.
# One codebase, one definition of what a scene render is. The cost is that this
# image carries the repository and needs the same Firebase service account the
# web app uses — a deliberate trade, explained in README.md.

FROM node:22-bookworm-slim

# FFmpeg and ffprobe. Debian's build has libx264, libvpx and the filter set the
# studio's camera moves need; `--no-install-recommends` keeps the image from
# pulling in a desktop's worth of codecs nothing here uses.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first, so a code change does not re-run the install. `npm ci`
# rather than `npm install`: the lockfile is the contract.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts || npm ci --ignore-scripts

# Then the parts of the app the worker actually imports. Not the whole tree: the
# dashboard, the pages and the public assets are never loaded in a container
# whose only job is to render.
COPY tsconfig.json ./
COPY src/backend ./src/backend
COPY src/shared ./src/shared
COPY infra/render-node ./infra/render-node

# tsx resolves the `@/` alias and runs the TypeScript directly, which is what
# keeps this worker on the same source as the app instead of a built copy that
# can fall behind.
RUN npm install --no-save tsx

ENV NODE_ENV=production
# ffmpeg uses every core it is given, so one job at a time per container. Two
# concurrent renders halve each other's speed and double the memory for nothing.
ENV WORKER_IDLE_MS=5000

# No EXPOSE and no port: this container does not serve, it drains a queue. It
# needs outbound HTTPS to the platform and to Firebase, and nothing inbound.
#
# DEPLOY THIS AS A CLOUD RUN JOB, not a service. A pull-based worker and a
# scale-to-zero service contradict each other: with no instance running nothing
# claims the queue. As a job on a schedule, with WORKER_EXIT_WHEN_IDLE=1, it
# starts, drains everything waiting, and exits — which really does cost nothing
# while idle. README.md has both shapes and the trade between them.
CMD ["node", "--import", "tsx", "infra/render-node/worker.mjs"]
