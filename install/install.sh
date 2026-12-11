#!/usr/bin/env bash
# Installs an alloco node on a Docker host: pulls the alloco image, then runs `alloco install` from
# it, with the host paths it sets up bound under /host. Every flag but --manifest goes on as given.
set -euo pipefail
export LC_ALL=C # character classes mean ASCII, whatever the operator's locale
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# A release's copy names its alloco image and holds its manifest.json on this line
# (install/stamp.sh), so it needs nothing on the host to read JSON; the repository's needs --image.
release_image='' release_manifest=''

# Absolute, without ., .., empty segments, a trailing slash or a colon (Docker's -v splits on it).
clean_path() { [[ $1 == /* && $1/ != *//* && $1/ != */./* && $1/ != */../* && $1 != *:* ]]; }

image=${ALLOCO_IMAGE:-} manifest=${ALLOCO_MANIFEST:-} root=/srv/alloco log_dir=
dry_run=0 args=() own=()
while [[ $# -gt 0 ]]; do
  case $1 in
    -h | --help)
      printf '%s\n' "Usage: install.sh [--image IMAGE [--manifest FILE|URL]] [--root DIR] [--log-dir DIR] [--dry-run] [FLAG...]" \
        "Runs \`alloco install\` from the alloco image, by default this release's." \
        "Every flag: docker run --rm IMAGE alloco install --help"
      exit 0 ;;
    --image=* | --manifest=* | --root=* | --log-dir=*)
      set -- "${1%%=*}" "${1#*=}" "${@:2}" && continue ;;
    --image | --manifest | --root | --log-dir)
      [[ $# -ge 2 && -n $2 ]] || die "$1 takes a value"
      name=${1#--} && printf -v "${name//-/_}" '%s' "$2"
      [[ $1 == --manifest ]] || args+=("$1" "$2")
      shift ;;
    # alloco install would read a boolean word after it as its value: the shim takes none.
    --dry-run) [[ ${2:-} =~ ^(true|yes|on|1|y|false|no|off|0|n)$ ]] && set -- --dry-run= "${@:3}" && continue
      dry_run=1 ;;
    --dry-run=* | --no-dry-run) die "pass --dry-run alone, without a value" ;;
    --) args+=("$@") && break ;;
    *) args+=("$1") ;;
  esac
  shift
done
# The shim's own flags go first: past a `--`, alloco install would read them as given.
[[ $dry_run -eq 0 ]] || own+=(--dry-run)
if [[ -z $image ]]; then
  [[ -z $manifest ]] || die "--manifest needs --image too: its images.alloco"
  [[ -n $release_image ]] || die "this install.sh is not a release's: pass --image IMAGE, or run a release's install.sh (https://github.com/xpdustry/alloco/releases/latest/download/install.sh)"
  image=$release_image manifest=$(mktemp) && trap 'rm -f -- "$manifest"' EXIT
  printf '%s\n' "$release_manifest" >"$manifest"
fi

[[ $dry_run -eq 1 || $(id -u) -eq 0 ]] || die "run as root (or try --dry-run)"
docker info >/dev/null 2>&1 || die "Docker is not installed or its daemon is not reachable"
for flag in root log-dir; do
  name=${flag//-/_} && dir=${!name}
  [[ $flag == log-dir && -z $dir ]] || clean_path "$dir" ||
    die "--$flag must be an absolute path without ., .., empty segments, a trailing slash or a colon: $dir"
done
[[ -z $log_dir || ($log_dir/ != "$root"/* && $root/ != "$log_dir"/*) ]] || die "--log-dir must be outside --root: $log_dir"

if [[ $manifest == https://* ]]; then
  download=$(mktemp) && trap 'rm -f -- "$download"' EXIT
  curl -fsSL "$manifest" -o "$download" || die "cannot download $manifest"
  manifest=$download
fi
# Only to bind it: the manifest is checked inside, against the image it names.
if [[ -n $manifest ]]; then
  manifest=$(readlink -f -- "$manifest") && [[ -r $manifest ]] || die "cannot read the manifest $manifest"
fi
word='^[^-[:space:][:cntrl:]][^[:space:][:cntrl:]]*$'
[[ $image =~ $word ]] || die "not an image reference (one word, not starting with -): '$image'"
docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image" >&2 || die "cannot pull $image"

# Read-only in a dry run; never `/`; the root once made, 0711 so a log shipper reaches only its logs.
rw=rw binds=() socket=$(readlink -f /var/run/docker.sock || printf /var/run/docker.sock)
[[ $dry_run -eq 0 ]] || rw=ro
[[ $dry_run -eq 1 || -d $root ]] || install -d -m 0711 -- "$root"
[[ $dry_run -eq 1 || -z $log_dir || -d $log_dir ]] || install -d -m 0755 -- "$log_dir"
for bind in "$root:$rw" ${log_dir:+"$log_dir:$rw"} "$socket:$rw" /sys/fs/cgroup:ro /etc/subuid:ro /etc/subgid:ro; do
  [[ ! -e ${bind%:*} ]] || binds+=(-v "${bind%:*}:/host$bind")
done
if [[ -n $manifest ]]; then binds+=(-v "$manifest:/manifest.json:ro") && own+=(--manifest /manifest.json); fi

# `--log-driver none` keeps the one-time bootstrap URL printed at the end out of Docker's log driver.
docker run --rm --log-driver none --network host --userns host "${binds[@]}" -e ALLOCO_IMAGE -e ALLOCO_BUILDER_IMAGE \
  -e ALLOCO_GATEWAY_IMAGE -e ALLOCO_NODE_ADDRESSES -e ALLOCO_ORIGINS -e ALLOCO_S3_LOOPBACK_ORIGINS \
  -e ALLOCO_USERNS_OFFSET -e ALLOCO_GATEWAY_CPU_MILLIS -e ALLOCO_GATEWAY_MEMORY_MIB -e ALLOCO_ADDRESS_POOL \
  "$image" alloco install --host-prefix /host --docker-socket "$socket" "${own[@]}" "${args[@]}"
