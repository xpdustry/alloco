#!/usr/bin/env bash
# Installs an alloco node on a Docker host: pulls the alloco image, then runs `alloco install` from
# it, with the host paths it sets up bound under /host. Every flag but --manifest goes on as given.
set -euo pipefail
export LC_ALL=C # character classes mean ASCII, whatever the operator's locale
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Absolute, without ., .., empty segments, a trailing slash or a colon (Docker's -v splits on it).
clean_path() { [[ $1 == /* && $1/ != *//* && $1/ != */./* && $1/ != */../* && $1 != *:* ]]; }

# The manifest's images.alloco, JSON-encoded by whichever reader the host has: an escape or a
# quote in what it prints marks a character no image reference holds, so one check below suffices.
manifest_image() {
  case ${reader##*/} in
    jq) jq -n '[inputs] | select(length == 1) | .[0] | objects | .images | objects | .alloco | strings' "$1" ;;
    python3) python3 -I -c 'import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
a = m.get("images") if isinstance(m, dict) else None
a = a.get("alloco") if isinstance(a, dict) else None
sys.exit(1) if not isinstance(a, str) else print(json.dumps(a))' "$1" ;;
    node) node -e 'const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const a = m?.images?.alloco;
typeof a === "string" ? console.log(JSON.stringify(a)) : process.exit(1)' "$1" ;;
  esac
}

image=${ALLOCO_IMAGE:-} manifest=${ALLOCO_MANIFEST:-} root=/srv/alloco containerd_root=
dry_run=0 args=() own=()
while [[ $# -gt 0 ]]; do
  case $1 in
    -h | --help)
      printf '%s\n' "Usage: install.sh [--image IMAGE | --manifest FILE|URL] [--root DIR] [--dry-run] [FLAG...]" \
        "Runs \`alloco install\` from the alloco image, by default the latest release's." \
        "Every flag: docker run --rm IMAGE alloco install --help"
      exit 0 ;;
    --image=* | --manifest=* | --root=* | --containerd-root=*)
      set -- "${1%%=*}" "${1#*=}" "${@:2}" && continue ;;
    --image | --manifest | --root | --containerd-root)
      [[ $# -ge 2 && -n $2 ]] || die "$1 takes a value"
      name=${1#--} && printf -v "${name//-/_}" '%s' "$2"
      [[ $1 == --manifest || $1 == --containerd-root ]] || args+=("$1" "$2")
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

[[ $dry_run -eq 1 || $(id -u) -eq 0 ]] || die "run as root (or try --dry-run)"
docker info >/dev/null 2>&1 || die "Docker is not installed or its daemon is not reachable"
clean_path "$root" ||
  die "--root must be an absolute path without ., .., empty segments, a trailing slash or a colon: $root"
# Its image store goes into the node's disk checks: containerd says where, if it is here.
if [[ -z $containerd_root ]]; then
  containerd_root=/var/lib/containerd
  # Its top-level root, before any [section], as a TOML "basic" or 'literal' string.
  line=$(command -v containerd >/dev/null && containerd config dump 2>/dev/null |
    sed -n '/^\[/q; /^root[[:blank:]]*=/{p;q}') || true
  toml="^root[[:blank:]]*=[[:blank:]]*(\"([^\"\\\\[:cntrl:]]*)\"|'([^'[:cntrl:]]*)')[[:blank:]]*\$"
  if [[ $line =~ $toml ]]; then containerd_root=${BASH_REMATCH[2]}${BASH_REMATCH[3]}
  elif [[ -n $line ]]; then die "cannot read containerd's root from \`$line\`: pass --containerd-root PATH"; fi
fi
clean_path "$containerd_root" && [[ $containerd_root != *,* ]] ||
  die "containerd's root must be an absolute path without ., .., a colon or a comma: $containerd_root"

[[ -n $image || -n $manifest ]] || manifest=https://github.com/xpdustry/alloco/releases/latest/download/manifest.json
if [[ $manifest == https://* ]]; then
  download=$(mktemp) && trap 'rm -f -- "$download"' EXIT
  curl -fsSL "$manifest" -o "$download" || die "cannot download $manifest"
  manifest=$download
fi
if [[ -n $manifest ]]; then
  manifest=$(readlink -f -- "$manifest") && [[ -r $manifest ]] || die "cannot read the manifest $manifest"
  # Only to pull and run it: the full manifest is checked inside, against the image it names.
  if [[ -z $image ]]; then
    reader=$(command -v jq || command -v python3 || command -v node) ||
      die "reading the manifest needs jq, python3 or node: install one, or pass --image"
    encoded=$(manifest_image "$manifest" 2>/dev/null) || encoded=
    from=" in $manifest's images.alloco"
    # Only a reference's own characters, between the quotes a JSON string has.
    [[ $encoded =~ ^\"([[:alnum:]_.:/@][[:alnum:]_.:/@-]*)\"$ ]] && image=${BASH_REMATCH[1]}
  fi
fi
word='^[^-[:space:][:cntrl:]][^[:space:][:cntrl:]]*$'
[[ $image =~ $word ]] || die "no image reference${from:-} (one word, not starting with -): '$image'"
docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image" >&2 || die "cannot pull $image"

# Read-only in a dry run, so it cannot change the host. Never `/`, and the root only once made.
rw=rw binds=() socket=$(readlink -f /var/run/docker.sock || printf /var/run/docker.sock)
[[ $dry_run -eq 0 ]] || rw=ro
[[ $dry_run -eq 1 || -d $root ]] || install -d -m 0700 -- "$root"
for bind in "$root:$rw" "/run:$rw" "/var/log:$rw" "$socket:$rw" \
  /sys/fs/cgroup:ro /etc/subuid:ro "$containerd_root:ro"; do
  [[ ! -e ${bind%:*} ]] || binds+=(-v "${bind%:*}:/host$bind")
done
# Skip read-only/symlinked /etc/tmpfiles.d (e.g. NixOS) so the installer warns instead of failing.
if [[ -d /etc/tmpfiles.d && ! -L /etc/tmpfiles.d && ($dry_run -eq 1 || -w /etc/tmpfiles.d) ]]; then binds+=(-v "/etc/tmpfiles.d:/host/etc/tmpfiles.d:$rw"); fi
if [[ -n $manifest ]]; then binds+=(-v "$manifest:/manifest.json:ro") && own+=(--manifest /manifest.json); fi

docker run --rm --network host --userns host "${binds[@]}" -e ALLOCO_IMAGE -e ALLOCO_BUILDER_IMAGE \
  -e ALLOCO_GATEWAY_IMAGE -e ALLOCO_NODE_ADDRESSES -e ALLOCO_ORIGINS -e ALLOCO_S3_LOOPBACK_ORIGINS \
  -e ALLOCO_USERNS_OFFSET "$image" alloco install --host-prefix /host --docker-socket "$socket" \
  --containerd-root "$containerd_root" "${own[@]}" "${args[@]}"
