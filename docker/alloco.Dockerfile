# syntax=docker/dockerfile:1.14@sha256:4c68376a702446fc3c79af22de146a148bc3367e73c25a5803d453b6b3f722fb

# Debian snapshot Release files expire. apt still verifies their signatures.
ARG BUN_IMAGE=oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d
# The base has the packages of the same day's snapshot, so its libraries match what apt installs.
ARG DEBIAN_IMAGE=debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
ARG DEBIAN_SNAPSHOT=20261123T000000Z

FROM ${BUN_IMAGE} AS workspace
WORKDIR /app
COPY bun.lock bunfig.toml package.json ./
COPY packages/cli/package.json packages/cli/
COPY packages/contract/package.json packages/contract/
COPY packages/core/package.json packages/core/
COPY packages/labs/package.json packages/labs/
COPY packages/mcp/package.json packages/mcp/
COPY packages/panel/package.json packages/panel/
COPY packages/runtime/package.json packages/runtime/
COPY packages/server/package.json packages/server/
COPY packages/worker/package.json packages/worker/
COPY scripts/package.json scripts/
COPY marketing/package.json marketing/
RUN bun install --frozen-lockfile --filter @alloco/panel --filter @alloco/scripts
COPY tsconfig.base.json ./
COPY packages/contract packages/contract

FROM workspace AS panel
COPY packages/panel packages/panel
RUN bun run build:panel

FROM workspace AS compile
COPY packages/cli packages/cli
COPY packages/core packages/core
COPY packages/mcp packages/mcp
COPY packages/runtime packages/runtime
COPY packages/server packages/server
COPY packages/worker packages/worker
COPY scripts scripts
COPY .agents/skills .agents/skills
ARG ALLOCO_VERSION
RUN : "${ALLOCO_VERSION:?Pass --build-arg ALLOCO_VERSION}" && \
    bun run build:binary --out-dir /out && mv "/out/alloco-linux-$(bun -p process.arch)" /out/alloco

# A release replaces this stage with the binary it publishes: --build-context binary=DIR.
FROM scratch AS binary
COPY --from=compile /out/alloco /alloco

FROM ${DEBIAN_IMAGE}

ARG TARGETARCH
ARG DEBIAN_SNAPSHOT
RUN set -eux; \
    sed -i "s|^URIs: http://deb.debian.org/\(debian[a-z-]*\)\$|URIs: http://snapshot.debian.org/archive/\\1/${DEBIAN_SNAPSHOT}|" \
      /etc/apt/sources.list.d/debian.sources; \
    test "$(grep -c "^URIs: http://snapshot.debian.org/archive/debian[a-z-]*/${DEBIAN_SNAPSHOT}$" /etc/apt/sources.list.d/debian.sources)" -eq 2; \
    packages="acl apparmor bzip2 ca-certificates catatonit conntrack curl file git gzip iproute2 jq nftables tar unzip util-linux xz-utils zstd"; \
    if [ "${TARGETARCH:-amd64}" = "amd64" ]; then packages="$packages lib32gcc-s1 lib32stdc++6"; fi; \
    apt-get -o Acquire::Check-Valid-Until=false update; \
    apt-get install -y --no-install-recommends $packages; \
    rm -rf /var/lib/apt/lists/*; \
    for tool in apparmor_parser catatonit conntrack ip nft setfacl zstd; do command -v "$tool"; done

ENV NODE_ENV=production \
    ALLOCO_PACKAGED=image \
    ALLOCO_PANEL_DIR=/app/panel \
    ALLOCO_RECIPES_DIR=/app/recipes
WORKDIR /app

COPY --chmod=u=rwX,go=rX recipes recipes
COPY --from=panel --chmod=u=rwX,go=rX /app/packages/panel/dist panel
# The licences of what the panel bundles ask to travel with it.
COPY --chmod=u=rwX,go=rX packages/panel/THIRD_PARTY.md THIRD_PARTY.md
COPY --from=binary --chmod=0755 /alloco /usr/local/bin/alloco

ARG ALLOCO_VERSION
LABEL org.opencontainers.image.title="alloco" \
      org.opencontainers.image.description="A single-node PaaS for game servers and web apps" \
      org.opencontainers.image.source="https://github.com/xpdustry/alloco" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${ALLOCO_VERSION}"

CMD ["/usr/local/bin/alloco", "serve"]
