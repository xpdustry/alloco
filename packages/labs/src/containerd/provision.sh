#!/usr/bin/env bash
# Turns a disposable Debian or Ubuntu VM into a lab: `test:containerd` and `test:recipes` run on it as root.
set -euxo pipefail
[[ $(id -u) -eq 0 ]] || { echo "run as root" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
# BuildKit's releases have no checksum file, so its programs come from its image.
buildkit=moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c
# Renovate moves a version and its checksum together, so they share a line.
case $(uname -m) in
  x86_64)
    arch=amd64 bun_arch=x64
    containerd=v2.4.4 containerd_sum=303459653ef8ca12ed05e636a7c0e320e5b801d71db10f66cb65e01add55c39b
    runc=v1.6.1 runc_sum=6365b6142b042ad76e8bee7e9d2e55713f6ff67e7a764590257fc70b1a63fac8
    bun=bun-v1.5.0 bun_sum=a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e ;;
  aarch64)
    arch=arm64 bun_arch=aarch64
    containerd=v2.4.4 containerd_sum=e103a31bb430f621cab5491fae107446de4692ca4e4324e12f316a6169c63ed1
    runc=v1.6.1 runc_sum=ee5749fa3e7478e8579c4c74db8d83f1a3636ce89f9527a83b573b468ab6eca5
    bun=bun-v1.5.0 bun_sum=24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159 ;;
  *) exit 1 ;;
esac

systemctl disable --now docker.socket docker.service containerd.service || true
packages=(acl apparmor apparmor-utils catatonit conntrack curl dnsutils e2fsprogs git iproute2 jq
  nftables python3 quota unzip util-linux xfsprogs zstd)
installed() { [[ $(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null) == installed ]]; }
missing=() modules=()
for package in "${packages[@]}"; do installed "$package" || missing+=("$package"); done
# The quota modules of a cloud kernel can be in a package of their own.
modinfo quota_v2 &>/dev/null || modules=("linux-modules-extra-$(uname -r)")
if ((${#missing[@]} + ${#modules[@]})); then
  apt-get update -qq
  if ((${#missing[@]})); then apt-get install -y -qq "${missing[@]}" >/dev/null; fi
  if ((${#modules[@]})); then apt-get install -y -qq "${modules[@]}" >/dev/null || true; fi
fi

work=$(mktemp -d) && cd "$work"
part=
trap 'rm -rf -- "$work" "$part"' EXIT
github=https://github.com
cache=${ALLOCO_PROVISION_CACHE:-/var/cache/alloco-provision}
mkdir -p "$cache"
fetch() {
  local sum=$1 file=$2 url=$3 cached=$cache/$1
  if ! sha256sum --check --status <<<"$sum  $cached"; then
    part=$(mktemp "$cache/.tmp.XXXXXX")
    curl -fsSL --retry 5 --retry-all-errors -o "$part" "$url"
    sha256sum --check --quiet <<<"$sum  $part"
    chmod 0644 "$part"
    mv "$part" "$cached"
  fi
  cp "$cached" "$file"
}
fetch "$containerd_sum" containerd.tgz "$github/containerd/containerd/releases/download/$containerd/containerd-${containerd#v}-linux-$arch.tar.gz"
fetch "$runc_sum" runc "$github/opencontainers/runc/releases/download/$runc/runc.$arch"
fetch "$bun_sum" bun.zip "$github/oven-sh/bun/releases/download/$bun/bun-linux-$bun_arch.zip"
tar -C /usr/local -xzf containerd.tgz
install -m 0755 runc /usr/local/sbin/runc
unzip -qj bun.zip && install -m 0755 bun /usr/local/bin/bun

# One ext4 filesystem with project quotas has containerd's snapshots and alloco's volumes.
if ! mountpoint -q /srv/alloco; then
  # GitHub's runners have most of their free space on a disk mounted at /mnt.
  image=/var/lab.img
  if mountpoint -q /mnt; then image=/mnt/lab.img; fi
  truncate -s 60G "$image"
  mkfs.ext4 -q -O quota,project -E quotatype=prjquota "$image"
  mkdir -p /srv/lab /var/lib/containerd /srv/alloco
  mount -o loop,prjquota "$image" /srv/lab
  # The engine would make `lab` private, and the install drill reads logs below it as nobody.
  mkdir -p /srv/lab/containerd /srv/lab/alloco/lab
  mount --bind /srv/lab/containerd /var/lib/containerd
  mount --bind /srv/lab/alloco /srv/alloco
fi

# Hosted runners share Docker Hub's pull limit. containerd falls back to Docker Hub on a miss.
mkdir -p /etc/containerd/certs.d/docker.io
cat >/etc/containerd/certs.d/docker.io/hosts.toml <<'TOML'
server = "https://registry-1.docker.io"
[host."https://mirror.gcr.io"]
  capabilities = ["pull", "resolve"]
TOML
rm -f /etc/containerd/config.toml
cat >/etc/systemd/system/containerd.service <<'UNIT'
[Unit]
After=network.target dbus.service
[Service]
ExecStartPre=-/sbin/modprobe overlay
ExecStart=/usr/local/bin/containerd
Type=notify
Delegate=yes
KillMode=process
Restart=always
RestartSec=5
LimitNPROC=infinity
LimitCORE=infinity
TasksMax=infinity
OOMScoreAdjust=-999
[Install]
WantedBy=multi-user.target
UNIT
mkdir -p /etc/buildkit
cat >/etc/buildkit/buildkitd.toml <<'TOML'
[registry."docker.io"]
  mirrors = ["mirror.gcr.io"]
TOML
cat >/etc/systemd/system/buildkitd.service <<'UNIT'
[Unit]
After=containerd.service
Requires=containerd.service
[Service]
ExecStart=/usr/local/bin/buildkitd --oci-worker=false --containerd-worker=true --containerd-worker-namespace=alloco
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now containerd
images=(ctr --namespace provision images)
"${images[@]}" pull --hosts-dir /etc/containerd/certs.d "docker.io/$buildkit" >/dev/null
mkdir buildkit
"${images[@]}" mount "docker.io/$buildkit" buildkit
install -m 0755 buildkit/usr/bin/{buildkitd,buildctl} /usr/local/bin/
"${images[@]}" unmount --rm buildkit
"${images[@]}" rm --sync "docker.io/$buildkit"
systemctl enable --now buildkitd
