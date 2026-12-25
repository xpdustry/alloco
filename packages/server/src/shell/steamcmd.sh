#!/bin/sh
# A recipe's `steamcmd` step.
set -eu
steamcmd_dir="$ALLOCO_SCRATCH/steamcmd"
if [ ! -x "$steamcmd_dir/steamcmd.sh" ]; then
  mkdir -p "$steamcmd_dir"
  curl -fsSL "$ALLOCO_STEAMCMD_URL" | tar -xz -C "$steamcmd_dir"
fi
set -- +force_install_dir "$ALLOCO_STEAM_DIR"
if [ -n "${ALLOCO_STEAM_USER:-}" ]; then
  set -- "$@" +login "$ALLOCO_STEAM_USER" "$ALLOCO_STEAM_PASSWORD"
else
  set -- "$@" +login anonymous
fi
set -- "$@" +app_update "$ALLOCO_STEAM_APP"
if [ -n "${ALLOCO_STEAM_BETA:-}" ]; then set -- "$@" -beta "$ALLOCO_STEAM_BETA"; fi
if [ "$ALLOCO_STEAM_VALIDATE" = "1" ]; then set -- "$@" validate; fi
mkdir -p "$ALLOCO_STEAM_DIR"
# SteamCMD from its tarball updates itself first and may exit before the app's turn, and a first
# app_update may fail for "Missing configuration": both exit 8, and a run again gets past them. A
# refused sign-in exits otherwise and is not tried again.
tries=1
while :; do
  code=0
  "$steamcmd_dir/steamcmd.sh" "$@" +quit || code=$?
  if [ "$code" -ne 8 ] || [ "$tries" -ge 3 ]; then exit "$code"; fi
  tries=$((tries + 1))
  echo "SteamCMD exited 8; trying again ($tries of 3)" >&2
done
