/**
 * A volume's tree as labs compare it: shell scripts run over its directory as any uid in the
 * share group, and a listing of every entry parsed into what a restore promises.
 */
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import * as Lab from "./Lab.ts";

/** Runs `script` with `sh -euc` as `user`, in `shareGid`, with the volume's directory at `/v`. */
export const shellIn = (directory: string, shareGid?: number) => (user: string, script: string) => {
  const [uid, gid = "0"] = Str.split(user, ":");
  const groups = shareGid === undefined ? "--clear-groups" : `--groups=${shareGid}`;
  return Lab.host("unshare", [
    "--mount",
    "sh",
    "-euc",
    'mkdir -p /v && mount --bind "$1" /v && shift && exec setpriv "$@"',
    "sh",
    directory,
    `--reuid=${uid}`,
    `--regid=${gid}`,
    groups,
    "sh",
    "-euc",
    script,
  ]);
};

/** Mode, owner and ACL of `/v/<path>`, in a stable order. */
export const sharingAcl = (path: string) =>
  [
    `find /v/${path} -maxdepth 0 | while IFS= read -r path; do`,
    '  stat -c "%n %a %u:%g" "$path"',
    '  getfacl -cp "$path" 2>/dev/null | grep -v "^$"',
    "done",
  ].join("\n");

/** One line per entry below `/v`: name, type, mode, uid, size, inode, link target, contents. */
const listing = (find: string) =>
  [
    "cd /v",
    `find . -mindepth 1 ${find} | LC_ALL=C sort | while IFS= read -r path; do`,
    '  line=$(stat -c "%F|%a|%u|%s|%i" "$path")',
    '  link=""; sum=""',
    '  if [ -L "$path" ]; then link=$(readlink "$path"); fi',
    '  if [ -f "$path" ] && [ ! -L "$path" ]; then sum=$(sha256sum "$path" | cut -d" " -f1); fi',
    '  printf "%s|%s|%s|%s\\n" "$path" "$line" "$link" "$sum"',
    "done",
  ].join("\n");

export const LISTING = listing("-print");

// Keep the directory itself, but never stat files the writer can rename during the walk.
export const SNAPSHOT_LISTING = listing("-path ./live -prune -print -o -print");

export interface Entry {
  readonly type: string;
  readonly mode: number;
  readonly uid: string;
  readonly size: number;
  readonly link: string;
  readonly sha256: string;
  /** The first name, in listing order, of the inode this entry is a name of. */
  readonly inode: string;
}

export const parse = (listing: string): Record<string, Entry> => {
  const entries: Record<string, Entry> = {};
  const firstNames = new Map<string, string>();
  for (const line of Arr.filter(Str.split(listing, "\n"), Str.isNonEmpty)) {
    const fields = Str.split(line, "|");
    const field = (index: number) => fields[index] ?? "";
    const path = field(0);
    const type = field(1);
    const inode = field(5);
    if (!firstNames.has(inode)) firstNames.set(inode, path);
    entries[path] = {
      type,
      mode: Number.parseInt(field(2), 8),
      uid: field(3),
      size: type === "directory" ? 0 : Number(field(4)),
      link: field(6),
      sha256: field(7),
      inode: firstNames.get(inode) ?? path,
    };
  }
  return entries;
};

/**
 * What a shared restore promises of an entry: everything but its group, its set-id bits on a
 * file, and group permissions that are the share group's to read and write (a symlink's mode is
 * no permission at all).
 */
export const promised = (entry: Entry) => ({
  ...entry,
  mode:
    entry.type === "symbolic link"
      ? 0
      : entry.mode & 0o707 & ~(entry.type === "directory" ? 0 : 0o6000),
});
