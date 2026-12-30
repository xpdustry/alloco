#!/bin/sh
# Builds /work/src with rootless BuildKit and streams the image to the FIFO /out/image as an OCI
# archive. `buildctl build` flags (`--opt build-arg:...`, `--secret ...`) arrive as arguments,
# and secret values only in the environment that `--secret ...,env=` names.
#
# BuildKit runs each RUN step in nested user and PID namespaces, so user commands cannot reach
# buildkitd, /work or their files' quota project.
#
# `buildctl` signs pulls in from $DOCKER_CONFIG/config.json, which holds ALLOCO_DOCKER_AUTH on the
# container's /run tmpfs until the exit trap removes it.
#
# `buildctl-daemonless.sh` stops buildkitd as soon as its one command ends, before BuildKit's
# background GC would run, so the cache is trimmed explicitly: first so the build starts with
# headroom, then on any exit. A killed builder (timeout, cancel) trims nothing: the
# node drops a cache it left too large.
set -eu
cd /work
# Holding both ends lets a build outlive an alloco restart: without a reader, buildctl waits on a
# full pipe instead of dying of SIGPIPE.
exec 3<> /out/image
# `--keep-storage` counts in MB (10^6 bytes).
trim() {
  buildctl-daemonless.sh prune --all --keep-storage "$ALLOCO_KEEP_MB" > /dev/null
}
auth_dir=
cleanup() {
  status=$?
  trap - EXIT
  if [ -n "$auth_dir" ]; then rm -rf "$auth_dir"; fi
  trim || echo "Trimming the build cache failed: the next build trims it first." >&2
  exit "$status"
}
trap cleanup EXIT
if [ -n "${ALLOCO_DOCKER_AUTH:-}" ]; then
  auth_dir=$(umask 077 && mktemp -d /run/docker.XXXXXX)
  (umask 077 && printf '%s' "$ALLOCO_DOCKER_AUTH" > "$auth_dir/config.json")
  export DOCKER_CONFIG="$auth_dir"
fi
unset ALLOCO_DOCKER_AUTH
# A build without a checkout has its Dockerfile alone as context.
if [ -n "${ALLOCO_DOCKERFILE_CONTENT:-}" ]; then
  mkdir -p src
  printf '%s\n' "$ALLOCO_DOCKERFILE_CONTENT" > "src/$ALLOCO_DOCKERFILE"
fi
unset ALLOCO_DOCKERFILE_CONTENT
trim
buildctl-daemonless.sh build --progress plain --frontend dockerfile.v0 \
  --local "context=/work/src/$ALLOCO_CONTEXT" --local "dockerfile=/work/src/$ALLOCO_CONTEXT" \
  --opt "filename=$ALLOCO_DOCKERFILE" \
  --output "type=oci,name=$ALLOCO_TAG,dest=-,compression=zstd" \
  "$@" > /out/image
