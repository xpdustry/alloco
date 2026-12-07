# syntax=docker/dockerfile:1.14@sha256:4c68376a702446fc3c79af22de146a148bc3367e73c25a5803d453b6b3f722fb
#
# The alloco node image. `docker run IMAGE` serves the node; `docker run IMAGE alloco …` runs the
# CLI (`alloco update run`, `alloco recover doctor`, …). Build from the repository root:
#
#   docker build -f docker/alloco.Dockerfile --build-arg ALLOCO_VERSION=0.0.0 -t alloco .
#
# Node refuses to strip types under `node_modules`, so the image keeps the workspace layout and
# `@alloco/contract` resolves through pnpm's symlink to `packages/contract/src`. glibc, not musl:
# `host/Native.ts` and the contained worker `dlopen` `libc.so.6` through `node:ffi`.
#
# Contained workers and recipe install steps run this same image, from these sources
# (`worker/AllocoWorker.ts`'s `WORKER_ENTRYPOINT`).

# Base images are pinned by digest and apt reads the Debian snapshot the base image names in its
# `debian.sources`, so rebuilds install the same packages. Snapshot Release files expire, hence
# `Check-Valid-Until=false`; apt still verifies their signatures over the base image's plain HTTP.
ARG NODE_IMAGE=node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
ARG DEBIAN_SNAPSHOT=20261123T000000Z
ARG PNPM_VERSION=12.5.1

FROM ${NODE_IMAGE} AS workspace
ARG PNPM_VERSION
RUN npm install --global --no-fund --no-audit --no-update-notifier "pnpm@${PNPM_VERSION}"
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/contract/package.json packages/contract/
COPY packages/server/package.json packages/server/
COPY packages/panel/package.json packages/panel/

FROM workspace AS panel
RUN pnpm install --frozen-lockfile --filter "@alloco/panel..."
COPY tsconfig.base.json ./
COPY packages/contract packages/contract
COPY packages/panel packages/panel
RUN pnpm build:panel

FROM workspace AS server-modules
RUN pnpm install --frozen-lockfile --prod --filter "@alloco/server..."

FROM ${NODE_IMAGE}

# - `setfacl`: share-group permissions and shared restores in the contained worker.
# - `xz`, `bzip2`, `gzip`, `zstd`, `tar`, `unzip`: contained-worker archives and GitHub releases.
# - `curl`, `jq`, `file`: recipe install steps (`recipe-core/Steps.ts`).
# - `lib32gcc-s1`, `lib32stdc++6` (amd64 only): SteamCMD's 32-bit glibc runtime.
# - `git`: fetching build sources.
ARG TARGETARCH
ARG DEBIAN_SNAPSHOT
RUN set -eux; \
    sed -i "s|^URIs: http://deb.debian.org/\(debian[a-z-]*\)\$|URIs: http://snapshot.debian.org/archive/\\1/${DEBIAN_SNAPSHOT}|" \
      /etc/apt/sources.list.d/debian.sources; \
    test "$(grep -c "^URIs: http://snapshot.debian.org/archive/debian[a-z-]*/${DEBIAN_SNAPSHOT}$" /etc/apt/sources.list.d/debian.sources)" -eq 2; \
    packages="acl ca-certificates curl jq file unzip tar gzip xz-utils bzip2 zstd git"; \
    if [ "${TARGETARCH:-amd64}" = "amd64" ]; then packages="$packages lib32gcc-s1 lib32stdc++6"; fi; \
    apt-get -o Acquire::Check-Valid-Until=false update; \
    apt-get install -y --no-install-recommends $packages; \
    rm -rf /var/lib/apt/lists/*; \
    command -v setfacl

ENV NODE_ENV=production \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning \
    ALLOCO_DATA_DIR=/data
WORKDIR /app

COPY --from=server-modules /app/node_modules node_modules
COPY --from=server-modules /app/packages/contract/node_modules packages/contract/node_modules
COPY --from=server-modules /app/packages/server/node_modules packages/server/node_modules
# World-readable whatever the host umask: workers run these files as the volume owner.
COPY --chmod=u=rwX,go=rX packages/contract/package.json packages/contract/
COPY --chmod=u=rwX,go=rX packages/contract/src packages/contract/src
COPY --chmod=u=rwX,go=rX packages/server/package.json packages/server/
COPY --chmod=u=rwX,go=rX packages/server/src packages/server/src
# Built-in recipes seeded on first boot (app/BuiltinRecipes.ts).
COPY --chmod=u=rwX,go=rX recipes recipes
COPY --from=panel /app/packages/panel/dist packages/panel/dist

# Stamp the build's version into `@alloco/contract` and the OCI label so runtime `/v1/healthz`,
# CLI, and image metadata always match. Placed last so apt-get and dependency layers stay cached.
# The image digest is unknown until push, so installer/updater pass it as `ALLOCO_IMAGE_DIGEST`.
ARG ALLOCO_VERSION
LABEL org.opencontainers.image.title="alloco" \
      org.opencontainers.image.description="A single-node PaaS for game servers and web apps" \
      org.opencontainers.image.source="https://github.com/xpdustry/alloco" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${ALLOCO_VERSION}"

RUN node --input-type=module -e ' \
  import * as fs from "node:fs"; \
  const v = process.env.ALLOCO_VERSION ?? ""; \
  const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u; \
  if (!semver.test(v)) { \
    console.error(`--build-arg ALLOCO_VERSION=${v} is not a valid SemVer/CalVer version`); \
    process.exit(1); \
  } \
  const file = "/app/packages/contract/src/Version.ts"; \
  const before = fs.readFileSync(file, "utf8"); \
  const line = `export const VERSION = ${JSON.stringify(v)};`; \
  const after = before.replace(/^export const VERSION = ".*";$/mu, line); \
  if (!after.includes(line)) { \
    console.error("could not stamp VERSION in /app/packages/contract/src/Version.ts"); \
    process.exit(1); \
  } \
  fs.writeFileSync(file, after, { mode: 0o644 }); \
  fs.chmodSync(file, 0o644); \
  const { VERSION, BUILDER_IMAGE } = await import(file); \
  if (VERSION !== v || !BUILDER_IMAGE) { \
    console.error(`Version.ts reports VERSION=${VERSION}, BUILDER_IMAGE=${BUILDER_IMAGE}; expected ${v}`); \
    process.exit(1); \
  }'

COPY --chmod=0755 <<'EOF' /usr/local/bin/alloco
#!/bin/sh
exec node /app/packages/server/src/app/Cli.ts "$@"
EOF

# The node listens on 127.0.0.1 in the host network namespace. `/v1/readyz` checks the store,
# Docker and the gateway's applied config; the installer and updater wait on this status, and
# Docker never restarts an unhealthy container.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.ALLOCO_PORT ?? 4180}/v1/readyz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "packages/server/src/app/Boot.ts"]
