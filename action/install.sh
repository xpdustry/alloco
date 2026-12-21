#!/usr/bin/env bash
# Installs the alloco CLI for the rest of a GitHub Actions job. By default it is the release this
# action is pinned to: `uses: xpdustry/alloco@vYYYY.M.N`, or a release's commit SHA.
set -euo pipefail
export LC_ALL=C
die() { printf '::error title=alloco::%s\n' "$*" >&2; exit 1; }

repository=https://github.com/xpdustry/alloco
releases=${ALLOCO_RELEASES_URL:-$repository/releases}
calver='^v[0-9]{4}\.[0-9]{1,2}\.[0-9]+$'

# The release tag pointing at `sha`, newest first, from the public repository: no token needed.
# Returns non-zero if the remote lookup itself fails; prints nothing when no release tag matches.
tag_of() {
  local tags
  tags=$(git ls-remote --tags "$repository.git" 'refs/tags/v*') || return 1
  awk -v sha="$1" '$1 == sha { sub("^refs/tags/", "", $2); sub("\\^\\{\\}$", "", $2); print $2 }' <<<"$tags" |
    grep -E "$calver" | sort -V -r | head -n 1 || true
}

# What the action was pinned with. `github.action_ref` is empty in some composite contexts; the
# runner checks a pinned action out under _actions/OWNER/REPO/REF, so its directory names it too.
pinned_ref() {
  if [[ -n ${ACTION_REF:-} ]]; then
    printf '%s\n' "$ACTION_REF"
  elif [[ ${GITHUB_ACTION_PATH:-} == */_actions/*/*/* ]]; then
    local rest=${GITHUB_ACTION_PATH#*/_actions/*/*/}
    printf '%s\n' "${rest%%/*}"
  fi
}

resolve() {
  local asked=${INPUT_VERSION:-} ref
  case $asked in
    preinstalled | latest) printf '%s\n' "$asked"; return ;;
    v*) printf '%s\n' "$asked"; return ;;
    [0-9]*) printf 'v%s\n' "$asked"; return ;;
    '') ;;
    *) die "version: expected vYYYY.M.N, latest or preinstalled, not '$asked'" ;;
  esac
  ref=$(pinned_ref)
  if [[ $ref =~ $calver ]]; then
    printf '%s\n' "$ref"
  elif [[ $ref =~ ^[0-9a-f]{40}$ ]]; then
    local tag
    tag=$(tag_of "$ref") ||
      die "cannot look up release tag for commit $ref: check network access or set version"
    [[ -n $tag ]] ||
      die "commit $ref does not match a published release tag: pin a release commit or set version"
    printf '%s\n' "$tag"
  else
    printf '::warning title=alloco::%s\n' \
      "this action is not pinned to a release (${ref:-local}), so it installs the latest CLI; pin it to a release or set version" >&2
    printf 'latest\n'
  fi
}

# One line of GITHUB_ENV each: a newline would set variables of its own for every later step.
url=${INPUT_URL:-}
[[ $url =~ ^https?://[^[:space:]]+$ ]] || die "url: expected an http:// or https:// URL on one line"
echo "ALLOCO_URL=$url" >>"$GITHUB_ENV"
# A job is no place to suggest an update, and its output is read by the next step.
echo "ALLOCO_NO_UPDATE_CHECK=1" >>"$GITHUB_ENV"

wanted=$(resolve)
if [[ $wanted == preinstalled ]]; then
  command -v alloco >/dev/null || die "version: preinstalled, but alloco is not on PATH"
else
  [[ $(uname -s) == Linux ]] || die "the alloco CLI runs on Linux x64 and arm64 runners only"
  case $(uname -m) in
    x86_64) asset=alloco-linux-x64 ;;
    aarch64 | arm64) asset=alloco-linux-arm64 ;;
    *) die "the alloco CLI runs on Linux x64 and arm64 runners only, not $(uname -m)" ;;
  esac
  if [[ $wanted == latest ]]; then
    base=$releases/latest/download
  else
    [[ $wanted =~ $calver ]] || die "version: expected vYYYY.M.N, not '$wanted'"
    base=$releases/download/$wanted
  fi
  bin=${RUNNER_TEMP:?}/alloco-cli
  mkdir -p "$bin"
  curl -fsSL --proto '=https' --retry 3 "$base/$asset.sha256" -o "$bin/$asset.sha256" ||
    die "cannot download the CLI from $base: is $wanted a published release?"
  curl -fsSL --proto '=https' --retry 3 "$base/$asset" -o "$bin/$asset"
  (cd "$bin" && sha256sum --check --status "$asset.sha256") || die "SHA-256 mismatch for $base/$asset"
  mv -f "$bin/$asset" "$bin/alloco"
  chmod 0755 "$bin/alloco"
  rm -f "$bin/$asset.sha256"
  echo "$bin" >>"$GITHUB_PATH"
  export PATH="$bin:$PATH"
fi

printed=$(alloco --version)
version=${printed#alloco v}
echo "Using $(command -v alloco): $printed"
echo "version=$version" >>"$GITHUB_OUTPUT"
