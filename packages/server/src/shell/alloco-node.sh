# shellcheck shell=sh
# `alloco install` writes HELPER_SOCKET, HELPER_NAME and HELPER_OPTIONS (one word per line) above.
set -eu
export CONTAINERD_ADDRESS="$HELPER_SOCKET" CONTAINERD_NAMESPACE=alloco
image_of() { ctr containers ls "$1" | awk 'NR == 2 { print $2 }'; }
image=${ALLOCO_IMAGE:-$(image_of "labels.\"alloco.self\"==$HELPER_NAME")}
image=${image:-$(image_of 'labels."alloco.self"')}
[ -n "$image" ] || { echo "error: No alloco image is in use here. Set ALLOCO_IMAGE to one." >&2; exit 1; }
[ -n "$(ctr images ls -q "name==$image")" ] || ctr images pull "$image" >&2
case ${1:-} in list | start | stop | remove | rename | logs | clear) set -- node "$@" ;; esac
set -- "$image" "alloco-tool-$$-$(date +%s)" alloco "$@"
set -f
IFS='
'
# shellcheck disable=SC2086 # Splits HELPER_OPTIONS into its lines.
exec ctr run --rm --net-host --with-ns pid:/proc/1/ns/pid --privileged --label alloco.tool=true \
  $HELPER_OPTIONS "$@"
