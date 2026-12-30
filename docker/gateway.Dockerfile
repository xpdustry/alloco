# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# The managed gateway: Caddy with the modules `domains/CaddyConfig.ts` uses: Cloudflare's DNS for
# DNS-01 challenges, and the CrowdSec bouncer.
#
#   docker build -f docker/gateway.Dockerfile -t alloco-gateway .
#
# `domains/CaddyContainer.ts` runs this image as root with `NET_BIND_SERVICE`, `caddy run --resume`,
# the admin API bound to `CADDY_ADMIN`, and `/data` and `/config` mounted as volumes. We omit the
# file capability from the official image because `no-new-privileges` ignores it anyway.

ARG CADDY_BUILDER=caddy:2.11.9-builder-alpine@sha256:86e132d1d6db8850352b2dbc15f82a4cb25363ac305ee41e11405873e5931f37
ARG CADDY_IMAGE=caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

FROM ${CADDY_BUILDER} AS build
ARG CADDY_DNS_CLOUDFLARE=v0.2.4
ARG CADDY_CROWDSEC_BOUNCER=v0.15.2
# xcaddy builds the release the builder image's `CADDY_VERSION` names, matching its tag.
RUN xcaddy build \
      --output /usr/bin/caddy \
      --with "github.com/caddy-dns/cloudflare@${CADDY_DNS_CLOUDFLARE}" \
      --with "github.com/hslatman/caddy-crowdsec-bouncer/http@${CADDY_CROWDSEC_BOUNCER}" \
      --with "github.com/hslatman/caddy-crowdsec-bouncer/appsec@${CADDY_CROWDSEC_BOUNCER}"

FROM ${CADDY_IMAGE}
LABEL org.opencontainers.image.title="alloco-gateway" \
      org.opencontainers.image.description="Managed Caddy gateway with Cloudflare DNS-01 and CrowdSec for alloco" \
      org.opencontainers.image.source="https://github.com/xpdustry/alloco" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /usr/bin/caddy /usr/bin/caddy
RUN caddy list-modules | grep -qx "dns.providers.cloudflare" \
  && caddy list-modules | grep -qx "http.handlers.crowdsec" \
  && caddy list-modules | grep -qx "http.handlers.appsec"
# A Unix socket by default, so a manual run on the host network does not expose `localhost:2019`
# to every local user.
ENV CADDY_ADMIN=unix//run/alloco/gateway/admin.sock
CMD ["caddy", "run", "--resume"]
