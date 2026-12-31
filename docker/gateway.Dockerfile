# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# The managed gateway: Caddy with the Cloudflare DNS provider `domains/CaddyConfig.ts` uses for DNS-01
# challenges.
#
#   docker build -f docker/gateway.Dockerfile -t alloco-gateway .
#
# `domains/CaddyContainer.ts` runs this image as root with `NET_BIND_SERVICE`, `caddy run --resume`,
# the admin API bound to `CADDY_ADMIN`, and `/data` and `/config` mounted as volumes. We omit the
# file capability from the official image because `no-new-privileges` ignores it anyway.

ARG CADDY_BUILDER=caddy:2.11.9-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b
ARG CADDY_IMAGE=caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

FROM ${CADDY_BUILDER} AS build
ARG CADDY_DNS_CLOUDFLARE=v0.2.4
# xcaddy builds the release the builder image's `CADDY_VERSION` names, matching its tag.
RUN xcaddy build \
      --output /usr/bin/caddy \
      --with "github.com/caddy-dns/cloudflare@${CADDY_DNS_CLOUDFLARE}"

FROM ${CADDY_IMAGE}
LABEL org.opencontainers.image.title="alloco-gateway" \
      org.opencontainers.image.description="Managed Caddy gateway with Cloudflare DNS-01 for alloco" \
      org.opencontainers.image.source="https://github.com/xpdustry/alloco" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /usr/bin/caddy /usr/bin/caddy
RUN caddy list-modules | grep -qx "dns.providers.cloudflare"
# A Unix socket by default, so a manual run on the host network does not expose `localhost:2019`
# to every local user.
ENV CADDY_ADMIN=unix//run/alloco/gateway/admin.sock
CMD ["caddy", "run", "--resume"]
