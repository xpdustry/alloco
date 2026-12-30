#!/bin/sh
# A recipe's `github_release` step.
set -eu
# GitHub's API answers 60 requests an hour for each address. A pattern that spells out one name,
# such as `^server\.jar$`, needs no list of assets: GitHub serves that asset at a URL of its own.
name=$(printf '%s\n' "$ALLOCO_GH_ASSET" | sed -En '/^\^([A-Za-z0-9_-]|\\\.)+\$$/{s/[$\^]//g;p;}')
if [ -n "$name" ]; then
  if [ -n "$ALLOCO_GH_TAG" ]; then release="download/$ALLOCO_GH_TAG"; else release=latest/download; fi
  url="https://github.com/$ALLOCO_GH_REPO/releases/$release/$name"
else
  if [ -n "$ALLOCO_GH_TAG" ]; then release="tags/$ALLOCO_GH_TAG"; else release=latest; fi
  url=$(curl -fsSL -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$ALLOCO_GH_REPO/releases/$release" |
    jq -r --arg pattern "$ALLOCO_GH_ASSET" \
      '[.assets[] | select(.name | test($pattern))][0].browser_download_url // empty')
  if [ -z "$url" ]; then
    echo "no asset of $ALLOCO_GH_REPO $release matches $ALLOCO_GH_ASSET" >&2
    exit 1
  fi
fi
download="$ALLOCO_SCRATCH/tmp/release.download"
if ! curl -fsSL -o "$download" "$url"; then
  echo "could not download $url" >&2
  exit 1
fi
if [ "$ALLOCO_GH_EXTRACT" = "1" ]; then
  mkdir -p "$ALLOCO_GH_DEST"
  case "$(file -b --mime-type "$download")" in
    application/zip) unzip -o -q "$download" -d "$ALLOCO_GH_DEST" ;;
    *) tar -xf "$download" -C "$ALLOCO_GH_DEST" ;;
  esac
  rm -f "$download"
else
  mkdir -p "$(dirname "$ALLOCO_GH_DEST")"
  mv -f "$download" "$ALLOCO_GH_DEST"
fi
