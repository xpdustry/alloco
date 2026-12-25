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

# Prints how to remove what a Docker-era node of $root left in the local Docker daemon. A container
# is this node's only if it is the node mounting $root/data, the gateway binding $root/run/gateway,
# or shares the installation ID of that gateway.
docker_leftovers() {
  local docker="docker --host unix:///var/run/docker.sock" # not the operator's remote context
  local id installation kind socket_dir sources node='' servers='' helpers='' networks='' unknown='' ours=' ' others=' '
  local copies='' volume source volumes=$root/engine/volumes
  local listed rows='' line nets incomplete=0
  $docker info >/dev/null 2>&1 || return 0
  if ! listed=$($docker ps -aq --filter label=org.opencontainers.image.title=alloco); then
    incomplete=1
    listed=''
  fi
  for id in $listed; do
    if ! sources=$($docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "$id"); then
      incomplete=1
      continue
    fi
    if [[ $sources == "$root/data" ]]; then node+=" $id"; fi
  done
  if ! listed=$($docker ps -aq --filter label=alloco.installation); then
    incomplete=1
    listed=''
  fi
  for id in $listed; do
    if ! line=$($docker inspect --format \
      '{{printf "%.12s" .Id}} {{index .Config.Labels "alloco.installation"}} {{index .Config.Labels "alloco.kind"}}{{range .Mounts}}{{if eq .Destination "/run/alloco/gateway"}} {{.Source}}{{end}}{{end}}' "$id"); then
      incomplete=1
      continue
    fi
    rows+="$line"$'\n'
  done
  while read -r id installation kind socket_dir; do
    [[ -n $id ]] || continue
    if [[ $kind == gateway ]]; then
      if [[ $socket_dir == "$root/run/gateway" ]]; then
        ours+="$installation "
        if ! line=$($docker inspect --format \
          '{{with .Mounts}}{{range .}}{{if eq .Destination "/data"}}{{.Name}} {{.Source}}{{end}}{{end}}{{end}}' "$id"); then
          incomplete=1
          continue
        fi
        read -r volume source <<<"$line"
        [[ -z $volume || -z $source ]] || copies+="  install -d -m 0700 $root/engine $volumes $volumes/$volume
  cp -aT $source $volumes/$volume/data
"
      else others+="$installation "; fi
    fi
  done <<<"$rows"
  sort_out() { # id, installation, name of the list it joins when it is this node's
    if [[ $ours == *" $2 "* ]]; then printf -v "$3" '%s' "${!3} $1"
    elif [[ $others != *" $2 "* ]]; then unknown+=" $1"; fi
  }
  while read -r id installation kind _; do
    case $kind in
      '') ;;
      gateway | server | builder) sort_out "$id" "$installation" servers ;;
      *) sort_out "$id" "$installation" helpers ;;
    esac
  done <<<"$rows"
  if ! nets=$($docker network ls --filter label=alloco.installation --format '{{.ID}} {{.Label "alloco.installation"}}'); then
    incomplete=1
    nets=''
  fi
  while read -r id installation; do [[ -z $id ]] || sort_out "$id" "$installation" networks; done <<<"$nets"

  if [[ -n $node$servers$helpers$networks ]]; then
    printf '%s\n' "Docker still has containers or networks of the Alloco node in $root." \
      "Stop every server in the panel first, so that games save. Then run:"
    [[ -z $node ]] || echo "  $docker stop$node"
    # These end by themselves, and unlike the others, this succeeds when they are gone.
    [[ -z $helpers ]] || echo "  $docker rm -f$helpers"
    [[ -z $servers ]] || echo "  $docker stop -t 120$servers"
    [[ -z $node ]] || echo "  cp -a $root/data $root/data.docker-$(date +%Y%m%d%H%M%S)"
    printf '%s' "$copies"
    [[ -z $node$servers ]] || echo "  $docker rm$node$servers"
    [[ -z $networks ]] || echo "  $docker network rm$networks"
    echo "Alloco's data stays in $root."
    [[ -z $node ]] || echo "Keep data.docker-*: this release changes the database, and going back to Docker needs that copy."
    [[ -z $copies ]] || echo "The other cp keeps the gateway's certificates."
    echo "Images that this node built from Git do not move. Build them again in the panel, then deploy the new builds."
  fi
  if [[ -n $unknown ]]; then
    printf '%s\n' "Docker has Alloco containers or networks that may belong to another installation:$unknown" \
      "Look at each one before you remove it. Do not remove another installation's:" \
      "  $docker inspect$unknown"
  fi
  if [[ $incomplete -eq 1 ]]; then
    printf '%s\n' "Docker did not finish inspecting every Alloco container or network. Check what remains with:" \
      "  $docker ps -a --filter label=alloco.installation" \
      "  $docker network ls --filter label=alloco.installation"
  fi
}
if command -v docker >/dev/null; then
  left=$(docker_leftovers 2>/dev/null)
  if [[ -n $left ]]; then
    left="This release requires containerd and cannot run beside its Docker containers.
$left
Then run install.sh again with --reconfigure."
    [[ $dry_run -eq 1 ]] || die "$left"
    echo "warning: $left" >&2
  fi
fi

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
