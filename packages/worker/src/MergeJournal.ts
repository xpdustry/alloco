/**
 * Crash-recovery journal for archive extraction merges. Written and fsynced at the volume root
 * before any move so the next job rolls back an interrupted merge instead of deleting replaced
 * originals in staging. Authenticated with a per-volume HMAC key so container processes cannot
 * forge rollback journals.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { NEW_FILE } from "./FileModeBits.ts";
import { RENAME_EXCHANGE, RENAME_NOREPLACE } from "./Libc.ts";
import { at, join, openRegular, type Root } from "./SafeDirectoryTree.ts";
import { errnoCode, isMissing, reasonOf } from "./WorkerRefusals.ts";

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
  const name = journalOf(staging);
  const temporary = `${name}.tmp`;
  root.removeAll(temporary);
  const fd = NodeFS.openSync(
    at(root.fd, temporary),
    O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW,
    NEW_FILE,
  );
  try {
    NodeFS.writeFileSync(fd, `${macOf(key, staging, json).toString("hex")}\n${json}`);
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
  read: (fd: number) => NodeFS.readFileSync(fd, "utf8"),
};

const syncRoot = (root: Root) => {
  const fd = NodeFS.openSync(`/proc/self/fd/${root.fd}`, NodeFS.constants.O_RDONLY);
  try {
    durable.sync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
};

const unreadable = (name: string, cause: unknown) =>
  new Error(
    `${name} cannot be read: ${reasonOf(cause)}. It records how to undo an interrupted extraction. Nothing was deleted. Try again`,
    { cause },
  );

/** The journal alloco wrote for `staging`, or `undefined` if none is there or its MAC is wrong. */
const read = (root: Root, staging: string, key: Buffer): Journal | undefined => {
  const name = journalOf(staging);
  const text = textOf(root, name);
  if (text === undefined) return undefined;
  const mac = Buffer.from(text.slice(0, MAC_HEX), "hex");
  const json = text.slice(MAC_HEX + 1);
  const expected = macOf(key, staging, json);
  if (text[MAC_HEX] !== "\n" || mac.length !== expected.length) return undefined;
  if (!NodeCrypto.timingSafeEqual(mac, expected)) return undefined;
  return Result.getOrThrowWith(decodeJournal(json), (error) => unreadable(name, error));
};

const textOf = (root: Root, name: string): string | undefined => {
  try {
    const fd = openRegular(root, name);
    if (fd === undefined) return undefined;
    try {
      return durable.read(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw unreadable(name, error);
  }
};

export const takesKept = (path: string, keep: ReadonlyArray<string>) =>
  keep.some((kept) => kept === path || kept.startsWith(`${path}/`));

/** Reverses completed moves in reverse order, skipping paths overlapping `keep`. Returns entries that failed to move back. */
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
      if (there === undefined || inodeOf(there) !== move.inode) continue;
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
 * if rollback is incomplete. Throws, changing nothing, if the journal cannot be read.
 */
export const recover = (
  root: Root,
  staging: string,
  keptAs: string,
  context: Recovery,
  rename: Rename = (from, to, flags) => root.rename(from, to, flags),
) => {
  const journal = read(root, staging, context.key);
  if (journal !== undefined && root.lstatIfAny(staging) !== undefined) {
    const stuck = undo(root, staging, journal.into, journal.moves, rename, context.keep);
    if (stuck.length > 0) keepAside(staging, keptAs, rename);
  }
  end(root, staging);
};
