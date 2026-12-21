# syntax=docker/dockerfile:1.14@sha256:4c68376a702446fc3c79af22de146a148bc3367e73c25a5803d453b6b3f722fb
#
# The alloco node image. `docker run IMAGE` serves the node; `docker run IMAGE alloco …` runs the
# CLI (`alloco update run`, `alloco recover doctor`, …). Build from the repository root:
#
#   docker build -f docker/alloco.Dockerfile --build-arg ALLOCO_VERSION=0.0.0 -t alloco .
#
# The node, its CLI and the contained worker run as bundled ESM (`app/Bundle.ts`) without
# `node_modules`: a few large modules cost far less memory than thousands of `.ts` files through
# Node's type stripper. Stack traces keep the sources' names; to map them to source lines too,
# run with `NODE_OPTIONS="--disable-warning=ExperimentalWarning --enable-source-maps"`, which
# costs ~85 MiB of heap. glibc, not musl: `host/Native.ts` and the contained worker `dlopen`
# `libc.so.6` through `node:ffi`.
#
# Contained workers and recipe install steps run this same image (`worker/AllocoWorker.ts`'s
# `WORKER_ENTRYPOINT`).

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
RUN pnpm install --frozen-lockfile --filter "@alloco/panel..." --filter "@alloco/server..."
COPY tsconfig.base.json ./
COPY packages/contract packages/contract

FROM workspace AS panel
COPY packages/panel packages/panel
RUN pnpm build:panel

FROM workspace AS server
COPY packages/server packages/server
COPY .agents/skills .agents/skills

# Stamp the build's version into `@alloco/contract` before bundling, so runtime `/v1/healthz`, the
# CLI, and image metadata always match. The image digest is unknown until push, so installer and
# updater pass it as `ALLOCO_IMAGE_DIGEST`.
ARG ALLOCO_VERSION
RUN node --input-type=module -e ' \
  import * as fs from "node:fs"; \
  const v = process.env.ALLOCO_VERSION ?? ""; \
  import { parseVersion } from "./packages/server/src/system/ReleaseVersion.ts"; \
  if (!parseVersion(v)) { \
    console.error(`--build-arg ALLOCO_VERSION=${v} is not a valid CalVer build`); \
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
  fs.writeFileSync(file, after); \
  const { VERSION, BUILDER_IMAGE } = await import(file); \
  if (VERSION !== v || !BUILDER_IMAGE) { \
    console.error(`Version.ts reports VERSION=${VERSION}, BUILDER_IMAGE=${BUILDER_IMAGE}; expected ${v}`); \
    process.exit(1); \
  }' \
  && node packages/server/src/app/Bundle.ts \
  && test "$(node packages/server/dist/app/Cli.mjs --version)" = "alloco v${ALLOCO_VERSION}"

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

# World-readable whatever the host umask: workers run these files as the volume owner. The panel
# and built-in recipes (app/BuiltinRecipes.ts) sit where `Boot.mjs` looks for them by default.
COPY --from=server --chmod=u=rwX,go=rX /app/packages/server/dist packages/server/dist
COPY --chmod=u=rwX,go=rX recipes recipes
COPY --from=panel /app/packages/panel/dist packages/panel/dist
# The licences of what the panel bundles ask to travel with it.
COPY --chmod=u=rwX,go=rX packages/panel/THIRD_PARTY.md packages/panel/THIRD_PARTY.md

ARG ALLOCO_VERSION
LABEL org.opencontainers.image.title="alloco" \
      org.opencontainers.image.description="A single-node PaaS for game servers and web apps" \
      org.opencontainers.image.source="https://github.com/xpdustry/alloco" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${ALLOCO_VERSION}"

COPY --chmod=0755 <<'EOF' /usr/local/bin/alloco
#!/bin/sh
exec node /app/packages/server/dist/app/Cli.mjs "$@"
EOF

# The node listens on 127.0.0.1 in the host network namespace. `/v1/readyz` checks the store,
# Docker and the gateway's applied config; the installer and updater wait on this status, and
# Docker never restarts an unhealthy container.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.ALLOCO_PORT ?? 4180}/v1/readyz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# V8 grows the young generation past 50 MiB under steady API traffic; 8 MiB semi-spaces keep it at
# 16 MiB for ~27 MiB less RSS at the same CPU. Only the node: workers and the CLI keep defaults.
CMD ["node", "--max-semi-space-size=8", "packages/server/dist/app/Boot.mjs"]
