#!/usr/bin/env bash
# Install the standalone CLI, or a node with the `alloco` binary of its image.
set -euo pipefail
export LC_ALL=C # character classes mean ASCII, whatever the operator's locale
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Absolute, without ., .., empty segments or a trailing slash, and only what `ctr --mount` takes.
clean_path() { [[ $1 == /* && $1/ != *//* && $1/ != */./* && $1/ != */../* && $1 =~ ^[A-Za-z0-9_@+./-]+$ ]]; }

# The release workflow replaces this line with the URL of its own tag.
release=https://github.com/xpdustry/alloco/releases/latest/download
mode='' image='' manifest='' root=/srv/alloco log_dir=
socket=${ALLOCO_CONTAINERD_SOCKET:-/run/containerd/containerd.sock}
dry_run=0 args=() own=() download='' stage=''
while [[ $# -gt 0 ]]; do
  case $1 in
    -h | --help)
      printf '%s\n' "Usage: install.sh --cli [--dry-run]" \
        "       install.sh [--server] [--manifest FILE|URL] [--image IMAGE] [--dry-run] [FLAG...]" \
        "--cli installs the Linux CLI into ~/.local/bin without sudo." \
        "--server (default) requires containerd 2 and its ctr command. Pass --image to skip manifest lookup with jq." \
        "Server flags: after an install, $root/bin/alloco install --help"
      exit 0 ;;
    --server | --cli)
      [[ -z $mode ]] || die "choose either --server or --cli"
      mode=$1 ;;
    --image=* | --manifest=* | --root=* | --log-dir=* | --socket=*)
      set -- "${1%%=*}" "${1#*=}" "${@:2}" && continue ;;
    --image | --manifest | --root | --log-dir | --socket)
      [[ $# -ge 2 && -n $2 ]] || die "$1 takes a value"
      name=${1#--} && printf -v "${name//-/_}" '%s' "$2"
      [[ $1 == --manifest || $1 == --socket || $1 == --root ]] || args+=("$1" "$2")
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
  if [[ $dry_run -eq 1 ]]; then echo "Would install $release/$asset to $bin/alloco"; exit 0; fi

  # Stage beside the destination so a failed download or incompatible binary leaves it intact.
  mkdir -p -- "$bin"
  stage=$(mktemp -d "$bin/.alloco.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  cd "$stage"
  curl -fsSL --proto '=https' "$release/$asset.sha256" -o checksum
  curl -fsSL --proto '=https' "$release/$asset" -o "$asset"
  actual=$(sha256sum "$asset")
  [[ $actual == "$(<checksum)" ]] || die "SHA-256 mismatch for $asset"
  chmod 0755 "$asset"
  "./$asset" --version || die "the alloco binary does not run on this host. It needs glibc. On NixOS, set programs.nix-ld.enable = true."
  mv -fT -- "$asset" "$bin/alloco"
  echo "Installed $bin/alloco"
  exit 0
fi

image=${image:-${ALLOCO_IMAGE:-}}
manifest=${manifest:-${ALLOCO_MANIFEST:-}}
# The shim's own flags go first: past a `--`, alloco install would read them as given.
[[ $dry_run -eq 0 ]] || own+=(--dry-run)
own+=(--root "$root")

[[ $dry_run -eq 1 || $(id -u) -eq 0 ]] || die "run as root (or try --dry-run)"
command -v ctr >/dev/null || die "install containerd 2, which comes with ctr"
socket=$(readlink -f -- "$socket" || printf %s "$socket")
export CONTAINERD_ADDRESS=$socket CONTAINERD_NAMESPACE=alloco
ctr version >/dev/null 2>&1 || die "containerd does not answer at $socket. Start it, or pass --socket."
for flag in root log-dir socket; do
  name=${flag//-/_} && dir=${!name}
  [[ $flag == log-dir && -z $dir ]] || clean_path "$dir" ||
    die "--$flag must be an absolute path of letters, digits and _ @ + . / - without ., .., empty segments or a trailing slash: $dir"
done
[[ -z $log_dir || ($log_dir/ != "$root"/* && $root/ != "$log_dir"/*) ]] || die "--log-dir must be outside --root: $log_dir"


# Root runs $root/bin/alloco, so nobody else may replace it.
if [[ -d $root && (! -O $root || -n $(find "$root" -maxdepth 0 -perm /022)) ]]; then
  unsafe="another user can change $root. Run: chown root: $root && chmod go-w $root"
  [[ $dry_run -eq 1 ]] || die "$unsafe"
  echo "warning: $unsafe" >&2
fi
trap '[[ -z $download ]] || rm -f -- "$download"; [[ -z $stage ]] || rm -rf -- "$stage"' EXIT

# Resolve the release once. The installer reads the same manifest that selected its image.
if [[ -z $image ]]; then
  command -v jq >/dev/null || die "install jq to read the release manifest"
  manifest=${manifest:-$release/manifest.json}
fi
if [[ $manifest == https://* ]]; then
  download=$(mktemp)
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
# ctr takes full references only.
ref=$image host=${image%%/*}
[[ $ref == */* ]] || ref=library/$ref
[[ $image == */* && ($host == *[.:]* || $host == localhost) ]] || ref=docker.io/$ref
[[ ${ref##*/} == *[:@]* ]] || ref+=:latest
[[ -n $(ctr images ls -q "name==$ref") ]] || ctr images pull "$ref" >&2 || die "cannot pull $ref"

# The root is made 0711, so a log shipper reaches only its logs. A dry run leaves it alone.
[[ $dry_run -eq 1 || -d $root ]] || install -d -m 0711 -- "$root"
if [[ $dry_run -eq 1 ]]; then stage=$(mktemp -d); else stage=$(mktemp -d "$root/.install.XXXXXXXX"); fi
# Without its own stdin, it would read the rest of this script from `curl | bash`.
ctr run --rm --label alloco.tool=true --mount "type=bind,src=$stage,dst=/out,options=rbind:rw" \
  "$ref" "alloco-install-$$-$(date +%s)" cp /usr/local/bin/alloco /out/alloco </dev/null ||
  die "cannot copy alloco out of $ref"
"$stage/alloco" --version >&2 || die "the alloco binary does not run on this host. It needs glibc. On NixOS, set programs.nix-ld.enable = true."
[[ -z $manifest ]] || own+=(--manifest "$manifest")
"$stage/alloco" install --socket "$socket" "${own[@]}" "${args[@]}" </dev/null
[[ $dry_run -eq 0 ]] || exit 0

link=/usr/local/bin/alloco
if [[ ! -e $link || $(readlink -f -- "$link") == "$root/bin/alloco" ]]; then
  [[ -d ${link%/*} ]] || (umask 022 && mkdir -p -- "${link%/*}") # NixOS does not have it
  ln -sfn -- "$root/bin/alloco" "$link"
else
  echo "warning: $link is another alloco. Use $root/bin/alloco for this node." >&2
fi
first=$(type -P alloco || true)
[[ -n $first ]] || echo "warning: ${link%/*} is not on this shell's PATH. Use $root/bin/alloco for this node." >&2
[[ -z $first || $(readlink -f -- "$first") == "$root/bin/alloco" || $first == "$link" ]] ||
  echo "warning: \`alloco\` runs $first in this shell. Use $root/bin/alloco for this node." >&2
if [[ -d /run/systemd/system ]]; then
  systemctl is-enabled --quiet containerd || echo "warning: containerd does not start at boot. Run: systemctl enable containerd" >&2
elif command -v rc-update >/dev/null; then
  rc-update show default | grep -w containerd >/dev/null || echo "warning: containerd does not start at boot. Run: rc-update add containerd default" >&2
fi
