# syntax=docker/dockerfile:1.14@sha256:4c68376a702446fc3c79af22de146a148bc3367e73c25a5803d453b6b3f722fb
#
# Privileged container image for `pnpm test:integration` (own Docker 29 daemon and ports 80/443).
# glibc (not musl): `host/Native.ts` and the contained worker `dlopen` `libc.so.6` via `node:ffi`,
# and `@effect/tsgo` bundles glibc binaries for `tsrs` and `oxlint`.

ARG NODE_IMAGE=node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
FROM ${NODE_IMAGE}
ARG PNPM_VERSION=12.5.1
ARG DOCKER_VERSION=29

# xfsprogs/e2fsprogs/acl/util-linux/mount: root-test quotas, loop mounts, chattr and ACLs.
# iproute2/iptables: dockerd bridge networking; zstd: tar reading .tar.zst backups.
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
      acl bzip2 e2fsprogs git iproute2 iptables mount unzip util-linux xfsprogs xz-utils zstd; \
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
# alloco-integration --prepare: unpacks stdin checkout into /cache/work and installs with /cache/pnpm-store.
# alloco-integration [--root] [--docker] [--canary] [-- ARG...]: runs suites against read-only
# /cache/work and prints final `alloco-telemetry {...}` JSON line.
set -euo pipefail
say() { echo "alloco-integration: $*"; }

if [[ ${1:-} == --prepare ]]; then
  rm -rf /cache/work
  mkdir -p /cache/work /cache/pnpm-store
  tar -x --no-same-owner -C /cache/work
  cd /cache/work
  CI=true pnpm install --frozen-lockfile --store-dir /cache/pnpm-store
  node packages/panel/genApi.ts
  exit 0
fi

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
[[ ${#suites[@]} -gt 0 ]] || { echo "alloco-integration: name --prepare, --root, --docker, --canary or several" >&2; exit 2; }
engine=0
[[ " ${suites[*]} " == *" docker "* || " ${suites[*]} " == *" canary "* ]] && engine=1

# cgroup v2: move processes out of the root cgroup so dockerd can enable subtree controllers.
cgroup=/sys/fs/cgroup
if [[ $engine == 1 && -f $cgroup/cgroup.controllers ]]; then
  mkdir -p $cgroup/init
  xargs -rn1 <$cgroup/cgroup.procs >$cgroup/init/cgroup.procs || true
  sed -e 's/ / +/g' -e 's/^/+/' <$cgroup/cgroup.controllers >$cgroup/cgroup.subtree_control
fi
# Privileged containers get a static /dev snapshot at start; pre-create loop nodes for XFS images.
for i in $(seq 0 63); do [[ -e /dev/loop$i ]] || mknod -m 0660 "/dev/loop$i" b 7 "$i"; done
if [[ $engine == 1 ]]; then
  lab-dockerd start
  # Load /prebuilt/images.tar unless the cached engine already loaded this exact manifest and tags.
  loaded=/var/lib/docker/.alloco-prebuilt
  if [[ -f /prebuilt/images.tar ]]; then
    have=1
    cmp -s /prebuilt/manifest.txt "$loaded" || have=0
    while [[ $have == 1 ]] && read -r tag _; do
      docker image inspect "$tag" >/dev/null 2>&1 || have=0
    done </prebuilt/manifest.txt
    if [[ $have == 1 ]]; then
      say "prebuilt images already loaded"
    else
      say "loading prebuilt images"
      rm -f "$loaded"
      docker load --quiet --input /prebuilt/images.tar >/dev/null
      cp /prebuilt/manifest.txt "$loaded"
    fi
  fi
fi
setup=$SECONDS

# /cache/work is mounted read-only: keep Vitest from writing caches or .vite-temp into it.
readonly=(--configLoader native --no-cache --no-fsModuleCache)
cd /cache/work
status=0
for suite in "${suites[@]}"; do
  say "running test:$suite"
  case $suite in
    root) pnpm test:root || status=$? ;;
    docker) pnpm test:docker "${readonly[@]}" "$@" || status=$? ;;
    canary) pnpm test:canary "${readonly[@]}" "$@" || status=$? ;;
  esac
done
# Clean shutdown keeps the cached /var/lib/docker volume consistent across runs.
[[ $engine == 0 ]] || lab-dockerd stop || true

# Report cgroup peak memory, CPU time, and volume usage (-x stays on each filesystem).
peak=null cpu=null
[[ -r $cgroup/memory.peak ]] && peak=$(( $(<$cgroup/memory.peak) / 1048576 ))
[[ -r $cgroup/cpu.stat ]] && cpu=$(awk '$1 == "user_usec" || $1 == "system_usec" { t += $2 } END { printf "%.1f", t / 1e6 }' $cgroup/cpu.stat)
used() { local mib; mib=$(du -smx "$1" 2>/dev/null | cut -f1); echo "${mib:-null}"; }
printf 'alloco-telemetry {"wallSeconds":%d,"setupSeconds":%d,"cpuSeconds":%s,"memoryPeakMiB":%s,"dockerMiB":%s,"srvMiB":%s,"tmpMiB":%s}\n' \
  "$SECONDS" "$setup" "$cpu" "$peak" "$(used /var/lib/docker)" "$(used /srv)" "$(used /tmp)"
exit "$status"
EOF

ENV ALLOCO_LAB_DOCKERD_CONTROL=/usr/local/bin/lab-dockerd
ENTRYPOINT ["alloco-integration"]
