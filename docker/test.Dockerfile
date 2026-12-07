# syntax=docker/dockerfile:1.14@sha256:4c68376a702446fc3c79af22de146a148bc3367e73c25a5803d453b6b3f722fb
#
# `pnpm test:integration`'s image, run privileged with its own Docker 29 daemon so the root,
# docker and canary suites get an engine and ports of their own wherever Docker runs. The checkout
# arrives as a tar stream on stdin, never a bind mount, so nothing lands in the host's working tree.
#
# glibc, not musl: `host/Native.ts` and the contained worker `dlopen` `libc.so.6` through
# `node:ffi`, and `@effect/tsgo` bundles only glibc builds of `tsrs` and `oxlint`.

ARG NODE_IMAGE=node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
FROM ${NODE_IMAGE}
ARG PNPM_VERSION=12.5.1
ARG DOCKER_VERSION=29

# - Docker CE and buildx: the labs' engine, and `docker build` of alloco's images.
# - `xfsprogs`, `e2fsprogs` (`chattr`), `acl`, `util-linux`, `mount`: the root rows' quotas,
#   loop mounts, immutable files and ACLs.
# - `iproute2`, `iptables`: dockerd's bridge networking.
# - `git`: Git builds' sources.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg; \
    install -m 0755 -d /etc/apt/keyrings; \
    curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc; \
    . /etc/os-release; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian ${VERSION_CODENAME} stable" \
      > /etc/apt/sources.list.d/docker.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      "docker-ce=5:${DOCKER_VERSION}.*" "docker-ce-cli=5:${DOCKER_VERSION}.*" containerd.io docker-buildx-plugin \
      acl bzip2 e2fsprogs git iproute2 iptables mount unzip util-linux xfsprogs xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    npm install --global --no-fund --no-audit --no-update-notifier "pnpm@${PNPM_VERSION}"

# Stands in for systemd's docker unit (`ALLOCO_LAB_DOCKERD_CONTROL`). `setsid` detaches dockerd
# from the lab that restarted it, so it outlives that call and `docker run --init` reaps it.
COPY --chmod=0755 <<'EOF' /usr/local/bin/lab-dockerd
#!/bin/bash
# lab-dockerd start|stop|restart
set -euo pipefail
pidfile=/run/lab-dockerd.pid
answers() { docker version >/dev/null 2>&1; }
start() {
  setsid dockerd >>/var/log/dockerd.log 2>&1 </dev/null &
  echo $! >"$pidfile"
  for _ in $(seq 600); do answers && return 0; sleep 0.1; done
  tail -n 40 /var/log/dockerd.log >&2
  echo "lab-dockerd: dockerd did not answer within 60s" >&2
  return 1
}
stop() {
  [[ -s $pidfile ]] || return 0
  local pid
  pid=$(<"$pidfile")
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 600); do
    kill -0 "$pid" 2>/dev/null || { rm -f "$pidfile"; return 0; }
    sleep 0.1
  done
  echo "lab-dockerd: dockerd ($pid) did not stop within 60s" >&2
  return 1
}
case ${1:-} in
  start) start ;;
  stop) stop ;;
  restart) stop && start ;;
  *) echo "usage: lab-dockerd start|stop|restart" >&2; exit 2 ;;
esac
EOF

COPY --chmod=0755 <<'EOF' /usr/local/bin/alloco-integration
#!/bin/bash
# alloco-integration [--root] [--docker] [--canary] [-- FILTER...]: unpacks the checkout from
# stdin into /cache/work, installs it, then runs each named suite in order. Filters go to
# `pnpm test:docker` and `pnpm test:canary`.
set -euo pipefail
suites=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --root) suites+=(root) ;;
    --docker) suites+=(docker) ;;
    --canary) suites+=(canary) ;;
    --) shift && break ;;
    *) echo "alloco-integration: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
[[ ${#suites[@]} -gt 0 ]] || { echo "alloco-integration: name --root, --docker, --canary or several" >&2; exit 2; }

# cgroup v2: leave the root cgroup so dockerd can hand its controllers down, as docker:dind does.
if [[ -f /sys/fs/cgroup/cgroup.controllers ]]; then
  mkdir -p /sys/fs/cgroup/init
  xargs -rn1 </sys/fs/cgroup/cgroup.procs >/sys/fs/cgroup/init/cgroup.procs || true
  sed -e 's/ / +/g' -e 's/^/+/' </sys/fs/cgroup/cgroup.controllers >/sys/fs/cgroup/cgroup.subtree_control
fi
# The node binds its image stores `rslave`, which Docker refuses under a private mount.
mount --make-rshared /
# A privileged container's /dev is a snapshot from start: loop devices the kernel adds later for
# the XFS images would be missing.
for i in $(seq 0 63); do [[ -e /dev/loop$i ]] || mknod -m 0660 "/dev/loop$i" b 7 "$i"; done
lab-dockerd start

rm -rf /cache/work
mkdir -p /cache/work /cache/pnpm-store
tar -x --no-same-owner -C /cache/work
cd /cache/work
CI=true pnpm install --frozen-lockfile --store-dir /cache/pnpm-store

status=0
for suite in "${suites[@]}"; do
  case $suite in
    root) pnpm test:root || status=$? ;;
    docker) pnpm test:docker "$@" || status=$? ;;
    canary) pnpm test:canary "$@" || status=$? ;;
  esac
done
# A clean stop keeps the cached data root consistent for the next run.
lab-dockerd stop || true
exit "$status"
EOF

ENV ALLOCO_LAB_DOCKERD_CONTROL=/usr/local/bin/lab-dockerd
# Without systemd, dockerd runs its own containerd under /var/lib/docker, not /var/lib/containerd.
ENV ALLOCO_LAB_IMAGE_STORES=/var/lib/docker
ENTRYPOINT ["alloco-integration"]
