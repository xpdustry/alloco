/**
 * Crash-recovery journal for archive extraction merges. Written and fsynced at the volume root
 * before any move so the next job rolls back an interrupted merge instead of deleting replaced
 * originals in staging. Authenticated with a per-volume HMAC key so container processes cannot
 * forge rollback journals.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { NEW_FILE } from "./FileModeBits.ts";
import { RENAME_EXCHANGE, RENAME_NOREPLACE } from "./Libc.ts";
import { at, join, openRegular, type Root } from "./SafeDirectoryTree.ts";
import { errnoCode, isMissing, reasonOf, Refused } from "./WorkerRefusals.ts";

const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = NodeFS.constants;

export interface Move {
  readonly child: string;
  readonly swap: boolean;
}

const Planned = Schema.Struct({
  child: Schema.String,
  swap: Schema.Boolean,
  /** Staged entry `dev:ino`, used to check whether the move completed. */
  inode: Schema.String,
});
type Planned = typeof Planned.Type;

const Journal = Schema.Struct({ into: Schema.String, moves: Schema.Array(Planned) });
type Journal = typeof Journal.Type;
const decodeJournal = Schema.decodeUnknownResult(Schema.fromJsonString(Journal));

export type Rename = (from: string, to: string, flags: number) => void;

export interface Recovery {
  readonly key: Buffer;
  /** Managed paths that recovery must never move or remove. */
  readonly keep: ReadonlyArray<string>;
}

const SUFFIX = ".journal";
const MAC_HEX = 64;
// Every file job reads a journal whole, some with 256 MiB of memory: 8 MiB takes 170 MiB to undo.
const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;

const journalOf = (staging: string) => `${staging}${SUFFIX}`;

export const stagingOf = (name: string, prefix: string) =>
  name.startsWith(prefix) && name.endsWith(SUFFIX) ? name.slice(0, -SUFFIX.length) : undefined;

export const flagsOf = (move: Move) => (move.swap ? RENAME_EXCHANGE : RENAME_NOREPLACE);

const inodeOf = (stat: NodeFS.BigIntStats) => `${stat.dev}:${stat.ino}`;

// Bind the MAC to `staging` so a journal copied beside another staging directory is rejected.
const macOf = (key: Buffer, staging: string, json: string) =>
  NodeCrypto.createHmac("sha256", key).update(`${staging}\n${json}`, "utf8").digest();

export const begin = (
  root: Root,
  staging: string,
  into: string,
  moves: ReadonlyArray<Move>,
  key: Buffer,
) => {
  const journal: Journal = {
    into,
    moves: moves.map((move) => ({
      ...move,
      inode: inodeOf(root.lstat(join(staging, move.child))),
    })),
  };
  const json = JSON.stringify(journal);
  const text = Buffer.from(`${macOf(key, staging, json).toString("hex")}\n${json}`, "utf8");
  if (text.byteLength > MAX_JOURNAL_BYTES) {
    throw new Refused(
      `the archive puts ${moves.length} items into folders that already exist, too many to undo if it is interrupted. Extract it into a new folder, or split the archive`,
    );
  }
  const name = journalOf(staging);
  const temporary = `${name}.tmp`;
  root.removeAll(temporary);
  const fd = NodeFS.openSync(
    at(root.fd, temporary),
    O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW,
    NEW_FILE,
  );
  try {
    NodeFS.writeFileSync(fd, text);
    durable.sync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  root.rename(temporary, name);
  syncRoot(root);
};

export const end = (root: Root, staging: string) => {
  root.removeAll(journalOf(staging));
  syncRoot(root);
};

export const durable = {
  sync: (fd: number) => NodeFS.fsyncSync(fd),
  read: (fd: number, bytes: number) => {
    const text = Buffer.alloc(bytes);
    let length = 0;
    while (length < bytes) {
      const count = NodeFS.readSync(fd, text, length, bytes - length, null);
      if (count === 0) break;
      length += count;
    }
    return text.toString("utf8", 0, length);
  },
};

const syncRoot = (root: Root) => {
  const fd = NodeFS.openSync(`/proc/self/fd/${root.fd}`, NodeFS.constants.O_RDONLY);
  try {
    durable.sync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
};

type Found =
  | { readonly _tag: "none" }
  | { readonly _tag: "damaged" }
  | { readonly _tag: "written"; readonly journal: Journal };

const NONE: Found = { _tag: "none" };
const DAMAGED: Found = { _tag: "damaged" };

/** Failures of the worker's moment, not of the file: a later job can read it. */
const PASSING = new Set(["EMFILE", "ENFILE", "ENOMEM", "EAGAIN", "EINTR"]);

/** The journal alloco wrote for `staging`. Anything alloco cannot have written counts as none. */
const read = (root: Root, staging: string, key: Buffer): Found => {
  const name = journalOf(staging);
  let text: string | undefined;
  try {
    text = textOf(root, name);
  } catch (error) {
    if (isMissing(error)) return NONE;
    if (!PASSING.has(errnoCode(error) ?? "")) return DAMAGED;
    throw new Error(
      `${name} cannot be read: ${reasonOf(error)}. It records how to undo an interrupted extraction. Nothing was deleted. Try again`,
      { cause: error },
    );
  }
  if (text === undefined) return NONE;
  const mac = Buffer.from(text.slice(0, MAC_HEX), "hex");
  const json = text.slice(MAC_HEX + 1);
  const expected = macOf(key, staging, json);
  if (text[MAC_HEX] !== "\n" || mac.length !== expected.length) return NONE;
  if (!NodeCrypto.timingSafeEqual(mac, expected)) return NONE;
  return Result.match(decodeJournal(json), {
    onFailure: () => DAMAGED,
    onSuccess: (journal): Found => ({ _tag: "written", journal }),
  });
};

/** Every file job runs as the volume's owner, which never changes once set. */
const couldBeOurs = (stat: { readonly uid: number | bigint; readonly size: number | bigint }) =>
  Number(stat.uid) === NodeProcess.geteuid?.() && stat.size <= MAX_JOURNAL_BYTES;

const textOf = (root: Root, name: string): string | undefined => {
  if (!couldBeOurs(root.lstat(name))) return undefined;
  const fd = openRegular(root, name);
  if (fd === undefined) return undefined;
  try {
    const stat = NodeFS.fstatSync(fd);
    return couldBeOurs(stat) ? durable.read(fd, stat.size) : undefined;
  } finally {
    NodeFS.closeSync(fd);
  }
};

export const takesKept = (path: string, keep: ReadonlyArray<string>) =>
  keep.some((kept) => kept === path || kept.startsWith(`${path}/`));

/**
 * Reverses completed moves in reverse order, skipping paths overlapping `keep`. Returns entries that
 * failed to move back, or whose original `staging` may still hold.
 */
export const undo = (
  root: Root,
  staging: string,
  into: string,
  moves: ReadonlyArray<Planned | Move>,
  rename: Rename,
  keep: ReadonlyArray<string> = [],
): ReadonlyArray<string> => {
  const stuck: Array<string> = [];
  for (const move of moves.toReversed()) {
    if ("inode" in move) {
      const there = root.lstatIfAny(join(into, move.child));
      if (there === undefined || inodeOf(there) !== move.inode) {
        const staged = move.swap ? root.lstatIfAny(join(staging, move.child)) : undefined;
        if (staged !== undefined && inodeOf(staged) !== move.inode) {
          stuck.push(`${move.child} (it changed since)`);
        }
        continue;
      }
    }
    if (takesKept(join(into, move.child), keep)) {
      stuck.push(`${move.child} (alloco manages it)`);
      continue;
    }
    try {
      rename(join(into, move.child), join(staging, move.child), flagsOf(move));
    } catch (error) {
      stuck.push(`${move.child} (${reasonOf(error)})`);
    }
  }
  return stuck;
};

const KEEP_ATTEMPTS = 8;

/** Renames `staging` to `keptAs` (or a suffixed name if taken) so future sweeps preserve unrestored originals. */
export const keepAside = (staging: string, keptAs: string, rename: Rename): string => {
  for (let attempt = 0; ; attempt += 1) {
    const name = attempt === 0 ? keptAs : `${keptAs}-${NodeCrypto.randomBytes(4).toString("hex")}`;
    try {
      rename(staging, name, RENAME_NOREPLACE);
      return name;
    } catch (error) {
      if (errnoCode(error) !== "EEXIST" || attempt === KEEP_ATTEMPTS) throw error;
    }
  }
};

/**
 * Rolls back an interrupted merge for `staging` if its journal MAC verifies, keeping `staging` aside
 * if rollback is incomplete. Throws, deleting nothing, if the journal cannot be read: for a lasting
 * reason only once, as `staging` is set aside first.
 */
export const recover = (
  root: Root,
  staging: string,
  keptAs: string,
  context: Recovery,
  rename: Rename = (from, to, flags) => root.rename(from, to, flags),
) => {
  const found: Found =
    root.lstatIfAny(staging) === undefined ? NONE : read(root, staging, context.key);
  if (found._tag === "damaged") {
    const kept = keepAside(staging, keptAs, rename);
    end(root, staging);
    throw new Refused(
      `an interrupted extraction could not be undone because its record is damaged. The items it replaced are in ${kept}. Move back what you need, then try again`,
    );
  }
  if (found._tag === "written") {
    const { into, moves } = found.journal;
    const stuck = undo(root, staging, into, moves, rename, context.keep);
    if (stuck.length > 0) keepAside(staging, keptAs, rename);
  }
  end(root, staging);
};
