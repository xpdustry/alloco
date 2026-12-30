#!/usr/bin/env bash
# Deploys one server and waits until its new run is ready; any failure fails the step. A server that
# is stopped or waits for others only takes the image at its next start: the step warns and passes.
#   image set   deploy that image
#   build true  build the server's Git build again at INPUT_REF, switch to it, then restart
#   neither     check the server's image tag again; restart when its digest moved
set -euo pipefail
export LC_ALL=C
die() { printf '::error title=alloco::%s\n' "$*"; exit 1; }

unit=${INPUT_UNIT:?}
image=${INPUT_IMAGE:-}
timeout=${INPUT_TIMEOUT:-15m}
[[ -n ${ALLOCO_TOKEN:-} ]] || die "token is empty: pass an agent token from your secrets"
[[ -n ${ALLOCO_URL:-} ]] || die "url is empty"
case ${INPUT_BUILD:-false} in
  true) build=1 ;;
  false | '') build=0 ;;
  *) die "build: expected true or false, not '$INPUT_BUILD'" ;;
esac
case ${INPUT_ROLLBACK:-true} in
  true | '') rollback=() ;;
  false) rollback=(--no-rollback) ;;
  *) die "rollback: expected true or false, not '$INPUT_ROLLBACK'" ;;
esac
[[ -z $image || $build -eq 0 ]] || die "set image or build, not both"

summary() { [[ -z ${GITHUB_STEP_SUMMARY:-} ]] || printf '%s\n' "$*" >>"$GITHUB_STEP_SUMMARY"; }
output() { printf '%s=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"; }

if [[ $build -eq 1 ]]; then
  server=$(alloco unit get "$unit" --json)
  project=$(jq -er '.unit.projectId' <<<"$server")
  # A token without Settings read on the server reads it without its process.
  jq -e '.unit.config.process != null' <<<"$server" >/dev/null ||
    die "the token cannot read $unit's process: building needs settings.read:$project, settings.write:$unit, servers.custom:$project and power.control:$unit"
  previous=$(jq -r '.unit.config.process.buildId // empty' <<<"$server")
  # The edit after the build is refused if someone changed the server meanwhile.
  revision=$(jq -er '.unit.revision' <<<"$server")
  [[ -n $previous ]] ||
    die "$unit runs no Git build: deploy it from the panel once, or set image instead of build"
  source=$(alloco build get "$previous" --json)
  jq -e '.build.repository != null' <<<"$source" >/dev/null ||
    die "$unit builds a Dockerfile of its own, which has no ref: leave build unset to build it again"
  args=(
    --project "$project"
    --repository "$(jq -er '.build.repository' <<<"$source")"
    --ref "${INPUT_REF:?}"
    --context "$(jq -er '.build.context' <<<"$source")"
    --dockerfile "$(jq -er '.build.dockerfile' <<<"$source")"
    # Its build arguments, secret ones included, stay on the node.
    --args-from "$previous"
  )
  integration=$(jq -r '.build.integrationId // empty' <<<"$source")
  [[ -z $integration ]] || args+=(--integration "$integration")
  build_id=$(alloco build create "${args[@]}" --no-wait --json | jq -er '.buildId')
  output build-id "$build_id"
  echo "::group::Build $build_id at $INPUT_REF"
  # Streams the log, and fails unless the build succeeded.
  alloco build log "$build_id" --follow --timeout "$timeout"
  echo "::endgroup::"
  alloco unit edit "$unit" --build "$build_id" --revision "$revision" --timeout "$timeout" >/dev/null
  echo "::group::Restart $unit"
  alloco unit restart "$unit" --timeout "$timeout"
  echo "::endgroup::"
  summary "Deployed build \`$build_id\` ($INPUT_REF) to \`$unit\`."
elif [[ -n $image ]]; then
  alloco unit deploy "$unit" --image "$image" --timeout "$timeout" "${rollback[@]}"
  summary "Deployed \`$image\` to \`$unit\`."
else
  alloco unit deploy "$unit" --timeout "$timeout" "${rollback[@]}"
  summary "Deployed \`$unit\`."
fi

# The server as it runs now; a token that may not read its process gets no image to show.
server=$(alloco unit get "$unit" --json)
if ! jq -e '.unit.runtime.ready' <<<"$server" >/dev/null; then
  state=$(jq -r '.unit.observedState // "unknown"' <<<"$server")
  printf '::warning title=alloco::%s\n' "$unit is $state, so nothing checked the new image. It takes it at its next start."
  summary "\`$unit\` is $state: nothing checked the new image."
fi
now=$(jq -r '.unit.config.process.imageDigest // .unit.config.process.image // empty' <<<"$server")
[[ -z $now ]] || output image "$now"

# Primary non-wildcard HTTP domain (preferring primary, then non-redirect), for GitHub environments.
domain=$(alloco domain list --unit "$unit" --json | jq -r '
  ([.domains[] | select(.kind == "http" and (.hostname | startswith("*.") | not))]
    | (map(select(.primary)) + map(select(.redirect == null)) + .)[0].hostname) // empty')
[[ -z $domain ]] || output url "https://$domain"
