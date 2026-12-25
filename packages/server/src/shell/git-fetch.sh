#!/bin/sh
# Fetches one commit with its history, tags and submodules into /work/src.
#
# Every git process, submodules' included (`-c` reaches them through GIT_CONFIG_PARAMETERS), is
# HTTPS-only with no redirects or hooks, and asks the credential helper only for URLs under the
# integration's. The wanted ref is fetched alone and verified before a second fetch adds the
# commit's history (commits only) and tags; that fetch never writes FETCH_HEAD, and the checkout
# names the verified commit. The context and Dockerfile must be a directory and a regular file in
# the commit's own tree, so no symlink can point BuildKit outside /work/src.
set -eu
umask 022
export HOME=/tmp GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
# git has no connect timeout of its own.
answer_seconds=30
rm -rf /work/src /work/image.tar /work/metadata.json
git init -q /work/src
cd /work/src
git remote add origin "$ALLOCO_REPOSITORY"
remote() {
  within=$1
  shift
  if [ -n "${GIT_TOKEN:-}" ]; then
    set -- -c "credential.$ALLOCO_CREDENTIAL_URL.helper=!f() { test \"\$1\" = get || exit 0; echo \"username=\$GIT_USER\"; echo \"password=\$GIT_TOKEN\"; }; f" "$@"
  fi
  status=0
  timeout --kill-after=5 "$within" git \
    -c protocol.allow=never -c protocol.https.allow=always \
    -c http.followRedirects=false \
    -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=60 \
    -c core.hooksPath=/dev/null -c submodule.recurse=false -c fetch.unpackLimit=0 \
    -c credential.helper= "$@" || status=$?
  if [ "$within" != 0 ] && { [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; }; then
    echo "$ALLOCO_REPOSITORY did not answer within $within s." >&2
  fi
  return "$status"
}
commit_id=
if printf '%s\n' "$ALLOCO_REF" | grep -Eqx '[0-9a-f]{40}|[0-9a-f]{64}'; then
  commit_id=$ALLOCO_REF
  want=$ALLOCO_REF
  remote "$answer_seconds" ls-remote -- origin HEAD > /dev/null
else
  case $ALLOCO_REF in
    refs/*) listed=$(remote "$answer_seconds" ls-remote -- origin "$ALLOCO_REF") ;;
    *) listed=$(remote "$answer_seconds" ls-remote -- origin "refs/heads/$ALLOCO_REF" "refs/tags/$ALLOCO_REF") ;;
  esac
  want=$(printf '%s\n' "$listed" | awk -F '\t' -v ref="$ALLOCO_REF" \
    '$2 == ref || $2 == "refs/heads/" ref || $2 == "refs/tags/" ref { print $2 }')
  if [ -z "$want" ]; then
    echo "No branch or tag is named $ALLOCO_REF." >&2
    exit 1
  fi
  if [ "$(printf '%s\n' "$want" | wc -l)" -ne 1 ]; then
    echo "$ALLOCO_REF names both a branch and a tag: give refs/heads/$ALLOCO_REF or refs/tags/$ALLOCO_REF." >&2
    exit 1
  fi
fi
remote 0 fetch -q --depth 1 --no-tags -- origin "$want"
if [ "$(wc -l < .git/FETCH_HEAD)" -ne 1 ]; then
  echo "Fetching $want brought more than one ref." >&2
  exit 1
fi
commit=$(git rev-parse --verify 'FETCH_HEAD^{commit}')
if [ -n "$commit_id" ] && [ "$commit" != "$commit_id" ]; then
  echo "$commit_id is not a commit." >&2
  exit 1
fi
if [ "$ALLOCO_CONTEXT" = "." ]; then prefix=; else prefix=$ALLOCO_CONTEXT/; fi
if [ -n "$prefix" ] && [ "$(git --literal-pathspecs ls-tree --format='%(objecttype)' "$commit" -- "$ALLOCO_CONTEXT")" != tree ]; then
  echo "There is no directory $ALLOCO_CONTEXT at $commit." >&2
  exit 1
fi
case $(git --literal-pathspecs ls-tree --format='%(objectmode)' "$commit" -- "$prefix$ALLOCO_DOCKERFILE") in
  100644 | 100755) ;;
  *)
    echo "There is no $prefix$ALLOCO_DOCKERFILE at $commit." >&2
    exit 1
    ;;
esac
remote 0 fetch -q --no-write-fetch-head --filter=tree:0 --unshallow --tags -- origin "$want"
remote 0 checkout -q --detach "$commit"
remote 0 submodule -q update --init --recursive --depth 1
# FetchScript.ts reads the commit from this line.
echo "alloco-commit $commit"
