/**
 * Builds the `git-fetch` worker request. Passes credentials via an env-backed git credential
 * helper scoped to the integration's URL (never in URLs, `.git/config`, or logs) and checks the
 * commit out into `/work/src` with its `.git`, history, tags and HTTPS submodules, so builds can
 * run `git rev-parse HEAD` and `git describe --tags`.
 */
import type { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";

import type * as StepDefinitions from "#ops/StepDefinitions.ts";

import { BUILDER_USER, contextPath } from "./BuildKit.ts";

export const COMMIT_PREFIX = "alloco-commit ";

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/** Connect/listing timeout because git has no connect timeout of its own. */
export const ANSWER_SECONDS = 30;
const LOW_SPEED_BYTES = 1024;
const LOW_SPEED_SECONDS = 60;

/**
 * Hardened git fetch. Every git process, submodules' included (`-c` reaches them through
 * `GIT_CONFIG_PARAMETERS`), is HTTPS-only with no redirects or hooks, and asks the credential
 * helper only for URLs under the integration's. The wanted ref is fetched alone and verified
 * before a second fetch adds the commit's history (commits only) and tags; that fetch never
 * writes `FETCH_HEAD`, and the checkout names the verified commit. The context and Dockerfile
 * must be a directory and a regular file in the commit's own tree, so no symlink can point
 * BuildKit outside `/work/src`.
 */
const SCRIPT = String.raw`set -eu
umask 022
export HOME=/tmp GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
rm -rf /work/src /work/image.tar /work/metadata.json
git init -q /work/src
cd /work/src
git remote add origin "$ALLOCO_REPOSITORY"
remote() {
  within=$1
  shift
  if [ -n "${"$"}{GIT_TOKEN:-}" ]; then
    set -- -c "credential.$ALLOCO_CREDENTIAL_URL.helper=!f() { test \"\$1\" = get || exit 0; echo \"username=\$GIT_USER\"; echo \"password=\$GIT_TOKEN\"; }; f" "$@"
  fi
  status=0
  timeout --kill-after=5 "$within" git -c protocol.allow=never -c protocol.https.allow=always     -c http.followRedirects=false     -c http.lowSpeedLimit=${LOW_SPEED_BYTES} -c http.lowSpeedTime=${LOW_SPEED_SECONDS}     -c core.hooksPath=/dev/null -c submodule.recurse=false -c fetch.unpackLimit=0     -c credential.helper= "$@" || status=$?
  if [ "$within" != 0 ] && { [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; }; then
    echo "$ALLOCO_REPOSITORY did not answer within $within s." >&2
  fi
  return "$status"
}
commit_id=
if printf '%s
' "$ALLOCO_REF" | grep -Eqx '[0-9a-f]{40}|[0-9a-f]{64}'; then
  commit_id=$ALLOCO_REF
  want=$ALLOCO_REF
  remote ${ANSWER_SECONDS} ls-remote -- origin HEAD > /dev/null
else
  case $ALLOCO_REF in
    refs/*) listed=$(remote ${ANSWER_SECONDS} ls-remote -- origin "$ALLOCO_REF") ;;
    *) listed=$(remote ${ANSWER_SECONDS} ls-remote -- origin "refs/heads/$ALLOCO_REF" "refs/tags/$ALLOCO_REF") ;;
  esac
  want=$(printf '%s
' "$listed" | awk -F '	' -v ref="$ALLOCO_REF"     '$2 == ref || $2 == "refs/heads/" ref || $2 == "refs/tags/" ref { print $2 }')
  if [ -z "$want" ]; then
    echo "No branch or tag is named $ALLOCO_REF." >&2
    exit 1
  fi
  if [ "$(printf '%s
' "$want" | wc -l)" -ne 1 ]; then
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
  100644|100755) ;;
  *)
    echo "There is no $prefix$ALLOCO_DOCKERFILE at $commit." >&2
    exit 1
    ;;
esac
remote 0 fetch -q --no-write-fetch-head --filter=tree:0 --unshallow --tags -- origin "$want"
remote 0 checkout -q --detach "$commit"
remote 0 submodule -q update --init --recursive --depth 1
echo "${COMMIT_PREFIX}$commit"
`;

export interface Source {
  readonly buildId: Ids.BuildId;
  readonly repository: string;
  readonly ref: string;
  readonly context: string;
  readonly dockerfile: string;
}

/** Git credential (`token` or `username:token`); defaults username to `x-access-token` for GitHub/Gitea. */
export interface Credential {
  /** Integration URL prefix the credential helper matches against. */
  readonly url: string;
  readonly secret: Redacted.Redacted<string>;
  readonly version: string;
}

const DEFAULT_USER = "x-access-token";

const split = (credential: Credential) => {
  const value = Redacted.value(credential.secret);
  const colon = value.indexOf(":");
  return colon === -1
    ? { user: DEFAULT_USER, token: value }
    : { user: value.slice(0, colon), token: value.slice(colon + 1) };
};

export const fetchRequest = (
  source: Source,
  image: string,
  scratch: string,
  network: string,
  credential: Credential | undefined,
): StepDefinitions.StepWorkerRequest => {
  const secret = credential === undefined ? undefined : split(credential);
  return {
    kind: "git-fetch",
    image,
    entrypoint: ["/bin/sh", "-c"],
    command: [SCRIPT, "git-fetch"],
    env: {
      ALLOCO_BUILD: source.buildId,
      ALLOCO_REPOSITORY: source.repository,
      ALLOCO_REF: source.ref,
      ALLOCO_CONTEXT: contextPath(source.context),
      ALLOCO_DOCKERFILE: source.dockerfile,
      ...(credential === undefined || secret === undefined
        ? {}
        : {
            ALLOCO_CREDENTIAL_URL: credential.url,
            GIT_USER: secret.user,
            GIT_TOKEN: { secret: Redacted.make(secret.token), version: credential.version },
          }),
    },
    user: BUILDER_USER,
    mounts: [{ type: "folder", source: scratch, target: "/work" }],
    network: { mode: "bridge", network },
    redact:
      credential === undefined || secret === undefined
        ? []
        : [credential.secret, Redacted.make(secret.token)],
  };
};

export const commitOf = (logs: string) =>
  Option.filter(
    Option.map(Arr.findLast(Str.split(logs, "\n"), Str.startsWith(COMMIT_PREFIX)), (line) =>
      Str.trim(line.slice(COMMIT_PREFIX.length)),
    ),
    (commit) => COMMIT.test(commit),
  );
