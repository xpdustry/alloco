#!/bin/sh
# Kills every process whose environment has the entry $1 (NAME=value) until none is left, then
# exits 0. Exits non-zero when a tool is missing or the processes outlive 20 rounds.
if ! command -v tr >/dev/null || ! command -v grep >/dev/null; then exit 127; fi
round=0
while :; do
  found=0
  for p in /proc/[0-9]*; do
    [ "${p#/proc/}" = "$$" ] && continue
    if tr '\0' '\n' < "$p/environ" 2>/dev/null | grep -qxF "$1"; then
      kill -KILL "${p#/proc/}" 2>/dev/null
      found=1
    fi
  done
  [ "$found" = 0 ] && exit 0
  round=$((round + 1))
  [ "$round" -ge 20 ] && exit 1
  sleep 0.1 2>/dev/null || sleep 1
done
