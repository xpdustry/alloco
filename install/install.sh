#!/usr/bin/env bash
# Install the standalone CLI or run the server installer from its Docker image.
set -euo pipefail
export LC_ALL=C # character classes mean ASCII, whatever the operator's locale
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Absolute, without ., .., empty segments, a trailing slash or a colon (Docker's -v splits on it).
clean_path() { [[ $1 == /* && $1/ != *//* && $1/ != */./* && $1/ != */../* && $1 != *:* ]]; }

latest=https://github.com/xpdustry/alloco/releases/latest/download
mode='' image='' manifest='' root=/srv/alloco log_dir=
dry_run=0 args=() own=()
while [[ $# -gt 0 ]]; do
  case $1 in
    -h | --help)
      printf '%s\n' "Usage: install.sh --cli [--dry-run]" \
        "       install.sh [--server] [--manifest FILE|URL] [--image IMAGE] [--dry-run] [FLAG...]" \
        "--cli installs the latest Linux CLI into ~/.local/bin without sudo or Docker." \
        "--server (default) requires Docker. Pass --image to skip manifest lookup with jq." \
        "Server flags: docker run --rm IMAGE alloco install --help"
      exit 0 ;;
    --server | --cli)
      [[ -z $mode ]] || die "choose either --server or --cli"
      mode=$1 ;;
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

if [[ $mode == --cli ]]; then
  [[ ${#args[@]} -eq 0 && -z $manifest ]] || die "--cli only accepts --dry-run"
  case $(uname -s)-$(uname -m) in
    Linux-x86_64) asset=alloco-linux-x64 ;;
    Linux-aarch64 | Linux-arm64) asset=alloco-linux-arm64 ;;
    *) die "the CLI supports Linux x64 and arm64" ;;
  esac
  bin=${HOME:?}/.local/bin
  if [[ $dry_run -eq 1 ]]; then echo "Would install $latest/$asset to $bin/alloco"; exit 0; fi

  # Stage beside the destination so a failed download or incompatible binary leaves it intact.
  mkdir -p -- "$bin"
  stage=$(mktemp -d "$bin/.alloco.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  cd "$stage"
  curl -fsSL --proto '=https' "$latest/$asset.sha256" -o checksum
  curl -fsSL --proto '=https' "$latest/$asset" -o "$asset"
  actual=$(sha256sum "$asset")
  [[ $actual == "$(<checksum)" ]] || die "SHA-256 mismatch for $asset"
  chmod 0755 "$asset"
  "./$asset" --version
  mv -fT -- "$asset" "$bin/alloco"
  echo "Installed $bin/alloco"
  exit 0
fi

image=${image:-${ALLOCO_IMAGE:-}}
manifest=${manifest:-${ALLOCO_MANIFEST:-}}
# The shim's own flags go first: past a `--`, alloco install would read them as given.
[[ $dry_run -eq 0 ]] || own+=(--dry-run)

[[ $dry_run -eq 1 || $(id -u) -eq 0 ]] || die "run as root (or try --dry-run)"
docker info >/dev/null 2>&1 || die "Docker is not installed or its daemon is not reachable"
for flag in root log-dir; do
  name=${flag//-/_} && dir=${!name}
  [[ $flag == log-dir && -z $dir ]] || clean_path "$dir" ||
    die "--$flag must be an absolute path without ., .., empty segments, a trailing slash or a colon: $dir"
done
[[ -z $log_dir || ($log_dir/ != "$root"/* && $root/ != "$log_dir"/*) ]] || die "--log-dir must be outside --root: $log_dir"

# Resolve latest once. The container reads the same manifest that selected its image.
if [[ -z $image ]]; then
  command -v jq >/dev/null || die "install jq to read the release manifest"
  manifest=${manifest:-$latest/manifest.json}
fi
if [[ $manifest == https://* ]]; then
  download=$(mktemp) && trap 'rm -f -- "$download"' EXIT
  curl -fsSL --proto '=https' "$manifest" -o "$download" || die "cannot download $manifest"
  manifest=$download
fi
if [[ -n $manifest ]]; then
  [[ -f $manifest && -r $manifest ]] || die "cannot read the manifest $manifest"
  manifest=$(readlink -f -- "$manifest")
fi
if [[ -z $image ]]; then
  image=$(jq -ers 'select(length == 1) | .[0] | select(.version | strings | length > 0)
    | .images.alloco | strings | select(test("\\A[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[0-9a-f]{64}\\z"))' <"$manifest") ||
    die "expected a release manifest with a version and a digest-pinned images.alloco"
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
