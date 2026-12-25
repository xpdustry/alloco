#!/bin/sh
# Builds /work/src with rootless BuildKit and streams the image to the FIFO /out/image as an OCI
# archive. `buildctl build` flags (`--opt build-arg:...`, `--secret ...`) arrive as arguments,
# and secret values only in the environment that `--secret ...,env=` names.
#
# BuildKit runs each RUN step in nested user and PID namespaces, so user commands cannot reach
# buildkitd, /work or their files' quota project.
#
# `buildctl` signs pulls in from $DOCKER_CONFIG/config.json. The node hands that file's content in
# ALLOCO_DOCKER_AUTH; it is written into a 0700 directory on the container's /run tmpfs, which the
# exit trap, set before that directory exists, removes. BuildKit describes its image in
# /work/metadata.json, never the log, so masking the log cannot garble it.
#
# `buildctl-daemonless.sh` stops buildkitd as soon as its one command ends, before BuildKit's
# background GC would run, so the cache is pruned explicitly: first so the build starts with
# headroom, then on any exit down to what is kept between builds. A build that failed with its
# cache at the cap skips that trim: the node reads the kernel's count (or, once BuildKit unlinked
# the failed step, the refusal in its output) to report it out of disk and empties that
# cache itself. A killed builder (timeout, cancel) runs no trap.
set -eu
cd /work
rm -f metadata.json
# Holding both ends lets a build outlive an alloco restart: without a reader, buildctl waits on a
# full pipe instead of dying of SIGPIPE.
exec 3<> /out/image
# `--keep-storage` counts in MB (10^6 bytes).
trim() {
  buildctl-daemonless.sh prune --all --keep-storage "$ALLOCO_KEEP_MB" > /dev/null
}
# statfs reports a directory with an inherited project quota by that quota (XFS, ext4).
full() {
  found=$(stat -f -c '%S %b %a %c %d' "$1") || return 1
  echo "$found" | awk '{
    bytes = $1 * $2 / 100; if (bytes < 4194304) bytes = 4194304
    files = $4 / 100; if (files < 16) files = 16
    exit !($1 * $3 <= bytes || ($4 > 0 && $5 <= files))
  }'
}
auth_dir=
cleanup() {
  status=$?
  trap - EXIT
  if [ -n "$auth_dir" ]; then rm -rf "$auth_dir"; fi
  if [ "$status" -eq 0 ] || ! full /work/buildkit; then
    trim || echo "Trimming the build cache failed: the next build trims it first." >&2
  fi
  exit "$status"
}
trap cleanup EXIT
if [ -n "${ALLOCO_DOCKER_AUTH:-}" ]; then
  auth_dir=$(umask 077 && mktemp -d /run/docker.XXXXXX)
  (umask 077 && printf '%s' "$ALLOCO_DOCKER_AUTH" > "$auth_dir/config.json")
  export DOCKER_CONFIG="$auth_dir"
fi
unset ALLOCO_DOCKER_AUTH
trim
buildctl-daemonless.sh build --progress plain --frontend dockerfile.v0 \
  --local "context=/work/src/$ALLOCO_CONTEXT" --local "dockerfile=/work/src/$ALLOCO_CONTEXT" \
  --opt "filename=$ALLOCO_DOCKERFILE" \
  --metadata-file /work/metadata.json \
  --output "type=oci,name=$ALLOCO_TAG,dest=-,compression=zstd" \
  "$@" > /out/image
