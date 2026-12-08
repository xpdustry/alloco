#!/usr/bin/env bash
# Prints install.sh as a release ships it: its stamp line set to the release's alloco image and
# manifest.json, so the released script installs that release without reading JSON on the host.
# Usage: install/stamp.sh MANIFEST IMAGE > install.sh
set -euo pipefail
export LC_ALL=C
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[[ $# -eq 2 ]] || die "usage: install/stamp.sh MANIFEST IMAGE"
# Unescaped line breaks and tabs only ever separate JSON tokens: one line holds it all the same.
manifest=$(tr -d '\n\r\t' <"$1") image=$2
# Single-quoted in the script: nothing in either may end the quotes or hide a character.
[[ -n $manifest && $manifest != *"'"* && $manifest != *[[:cntrl:]]* ]] ||
  die "$1 is empty, or holds a single quote or a control character"
[[ $image =~ ^[[:alnum:]_.:/@][[:alnum:]_.:/@-]*$ && $manifest == *"\"$image\""* ]] ||
  die "$image is not an image reference its manifest names"

STAMP="release_image='$image' release_manifest='$manifest'" awk '
  $0 == "release_image='\'''\'' release_manifest='\'''\''" { print ENVIRON["STAMP"]; stamped++; next }
  { print }
  END { exit stamped != 1 }' "$(dirname -- "$0")/install.sh" ||
  die "install.sh has no single stamp line to set"
