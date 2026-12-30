# syntax=docker/dockerfile:1

# One image, `server`, and the whole install: the core, and the page behind nginx in the same
# container. docs/operating.md § Docker says why each choice here is made.

ARG PNPM_VERSION=11.23.0

# Every base is a version and a digest. A tag can be moved to new code, and these were `latest` and
# `22`, so two builds of one release tag could hold a different uv and a different Node. The digest is
# the multi-platform index's, so amd64 and arm64 both resolve from it. Written out in each FROM rather
# than in an ARG, because .github/dependabot.yml keeps them current and reads the FROM line.
FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv

# Every package the lockfile names, downloaded before any source is copied, so the layer is reused
# until the lockfile changes. It was `COPY . .` then install, which re-downloaded everything on any
# edit: CI exports layers to its cache but not cache mounts, so the store never survived a run.
FROM node:22.24.0-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63 AS deps
ARG PNPM_VERSION
RUN npm install --global pnpm@${PNPM_VERSION}
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch

FROM deps AS source
COPY . .
RUN pnpm install --frozen-lockfile --offline

FROM source AS build
RUN pnpm exec turbo run build --filter=./apps/server...
# The server and what it imports, with production dependencies only and the workspace packages
# copied in as real directories rather than links into a tree this stage leaves behind. Not
# --offline: a legacy deploy resolves again and needs registry metadata that `pnpm fetch` does not
# keep, though every tarball it links is already in the store.
RUN pnpm --filter ./apps/server deploy --prod --legacy /out

# From `source` rather than `build`, so the page builds beside the server instead of after its
# deploy. Under arm64 emulation the two builds were 163s and 115s back to back.
FROM source AS web-build
RUN pnpm exec turbo run build --filter=./apps/web...

# Debian rather than Alpine: cbor-extract, under ServerKit's authentication package, has no musl
# prebuild, and would need a compiler in the image to build one.
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS server

# ffmpeg for mp3, opus and flac, which docs/operating.md § Formats says the SDK cannot frame itself.
# Debian's build has all three encoders. tini because node as PID 1 reaps nothing, and pip and the
# workers leave orphans behind them. No python3, on purpose: see the seeded config in entrypoint.mjs.
# gcc and libc6-dev because Triton, under vLLM, compiles a small C helper the first time a worker
# launches a kernel, and without a C compiler Orpheus's `full` build failed every load with "Failed
# to find C compiler". C only, and no CUDA toolkit: nothing here compiles C++ or CUDA. nginx for the
# page and its proxy, which the entrypoint starts beside the server. git because pip clones any
# dependency named by git+https: Chatterbox's upstream names its watermarker that way, and without
# git every Chatterbox install failed with "Cannot find command 'git'", whatever the adapter pinned.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates ffmpeg tini gcc libc6-dev nginx git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=uv /uv /usr/local/bin/uv

# The workers' env is constructed and drops LD_LIBRARY_PATH and CUDA_*, but the NVIDIA runtime reads
# this at container creation, not the worker. A CUDA base image sets it; this one has to. Inert
# without a GPU.
ENV NVIDIA_DRIVER_CAPABILITIES=compute,utility

# HOME is the downloads volume, because everything an engine fetches already lands under HOME: the
# virtualenvs, uv's interpreters, pip's cache, and each engine's weights. Setting it is what puts all
# of them in a volume without the core or an engine knowing it is in a container.
ENV HOME=/data \
    RHAPSODE_CONFIG=/config/rhapsode.config.json

# Tells GET /update to show `docker compose pull` rather than a release page. Here rather than in
# compose.yaml, because that file is downloaded once and never refreshed, and this is what an upgrade
# replaces. protocol.md § 9.
ENV RHAPSODE_DISTRIBUTION=docker

# 10001 by default. Compose runs it as PUID:PGID instead, which on unraid is 99:100, so both volumes
# are writable by any uid: a named volume keeps the mode it was created with, and a uid that cannot
# write /data fails its first install, deep in a pip traceback.
RUN groupadd --gid 10001 rhapsode \
    && useradd --uid 10001 --gid rhapsode --no-create-home --home-dir /data rhapsode \
    && mkdir -p /config /data \
    && chown rhapsode:rhapsode /config /data \
    && chmod 0777 /config /data

WORKDIR /app
COPY --from=build /out ./
COPY python ./python
COPY --from=web-build /src/apps/web/dist ./web
COPY docker/server/entrypoint.mjs ./docker-entrypoint.mjs
COPY docker/server/nginx.conf.template ./nginx.conf.template

USER rhapsode
VOLUME ["/config", "/data"]
# The API, and the page. The page's port carries the management token to the install routes, so
# compose publishes it on 127.0.0.1 only. docs/operating.md § Docker.
EXPOSE 8080 8081
# Through the page's proxy, so healthy means nginx and the core both answer.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s \
    CMD ["node", "-e", "fetch('http://127.0.0.1:8081/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# Exec form, so SIGTERM reaches node and drains as docs/operating.md § Shutting down describes.
ENTRYPOINT ["tini", "--", "node", "/app/docker-entrypoint.mjs"]
