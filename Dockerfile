# syntax=docker/dockerfile:1
# Castwright container image (ops-2, #433). See docs/features/307-docker-lean-image.md.
# Lean on purpose: ffmpeg, the voice engine runtime, voices and the analysis
# model are installed by the setup wizard on first load, onto the /data volume.

FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY . .
RUN npm ci --ignore-scripts && npm --prefix server ci
# The release workflow passes the signed companion APK; without it the image has none.
ARG COMPANION_APK_SRC=
# The image is built from the release zip (minus its source folders), so there is
# one list of runtime files (scripts/build-release-zip.mjs MANIFEST), not two.
RUN npm run build \
 && node scripts/build-release-zip.mjs --version v0.0.0 --out /tmp/app.zip \
 && npm --prefix server prune --omit=dev
RUN apt-get update && apt-get install -y --no-install-recommends unzip \
 && unzip -q /tmp/app.zip -d /tmp && mv /tmp/castwright-v0.0.0 /app \
 && mv server/node_modules /app/server/node_modules \
 && cp LICENSE NOTICE /app/ && rm -rf /app/src /app/server/src \
 && find /app -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
 && find /app/server/dist -type f -name '*.test.*' -delete

# Ubuntu 24.04: the validated Linux target. It has Python 3.12 (the only version
# the sidecar accepts), which builds the runtime on first load. No ffmpeg: its
# package brings LLVM and graphics drivers; the wizard installs a pinned build.
# AMD's torch needs libatomic1 to load; libnuma1 stops an error line at each start.
FROM ubuntu:24.04 AS runtime
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl libatomic1 libgomp1 libnuma1 lsof mkcert procps python3.12 python3.12-venv tini xz-utils \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=build /app ./
# The tested set of exact package versions. PIP_CONSTRAINT points every pip run
# at it, so without this copy every one of them fails.
COPY docker/constraints.txt /app/docker/constraints.txt
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/castwright-entrypoint
# Paths the app writes under its own root have no env override; they live on the
# /data volume through these links. voices/ (not voices/kokoro/) is the link, so
# code that deletes and re-creates a model folder keeps working. The empty .env
# silences the server's "running on DEFAULTS" warning: here, env IS the config.
RUN rm -rf server/tts-sidecar/voices server/tts-sidecar/.run server/handoff server/audio \
 && ln -s /data/voices server/tts-sidecar/voices \
 && ln -s /data/sidecar-run server/tts-sidecar/.run \
 && ln -s /data/handoff server/handoff \
 && ln -s /data/audio server/audio \
 && touch server/.env
# HOME is not set here: `docker exec` shells and the health check run as root and
# would read files the app can write. The entrypoint sets HOME=/data for the app,
# which puts user settings, the Hugging Face cache, XTTS weights and the mkcert CA
# on the volume. LAN_HTTPS and BIND_HOST are deliberately NOT set: a
# bare `docker run -p 8080:8080` must not expose an unauthenticated API.
# TRUST_STORES=nss keeps mkcert (entrypoint and in-app button) away from the
# system trust store, which needs root. The CA lives in /data, so paired devices
# stay paired across containers.
ENV NODE_ENV=production APP_RUN_DIR=/data/run APP_LOG_DIR=/data/logs \
    WORKSPACE_DIR=/workspace PYTHONDONTWRITEBYTECODE=1 CASTWRIGHT_CONTAINER=1 \
    TRUST_STORES=nss
# The runtime and ffmpeg live on the /data volume, so they outlive the container.
# PATH stays system-only: /data belongs to the app user, and the entrypoint and
# health check run as root. The entrypoint adds /data/bin for the app alone.
ENV SIDECAR_VENV_DIR=/data/venv PIP_NO_CACHE_DIR=1 \
    PIP_CONSTRAINT=/app/docker/constraints.txt
VOLUME ["/data", "/workspace"]
EXPOSE 8080 8443
# -q, first: no curlrc is read. --noproxy: a proxy set for the container would
# otherwise get these calls, and a healthy app would read as unhealthy.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s CMD \
  curl -q -fsS --noproxy '*' "http://127.0.0.1:${PORT:-8080}/api/health" || curl -q -fsSk --noproxy '*' "https://127.0.0.1:${LAN_HTTPS_PORT:-8443}/api/health"
ENTRYPOINT ["tini", "-g", "--", "castwright-entrypoint"]
# Not `npm run start:prod`: that starts the server detached and exits, which
# would stop the container.
CMD ["node", "--report-exclude-env", "--report-exclude-network", "dist/index.js"]
