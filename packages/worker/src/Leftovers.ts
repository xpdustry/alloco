/**
 * Manages reserved `.alloco-*` root entries (extraction staging dirs, merge journals, temp files)
 * left behind by interrupted jobs. A container process can create `.alloco-*` files too, so
 * sweeps authenticate merge journals with the volume key and never touch managed paths.
 */
import * as NodeFS from "node:fs";

import * as MergeJournal from "./MergeJournal.ts";
import { fdPath, type Root } from "./SafeDirectoryTree.ts";

export const EXTRACT_PREFIX = ".alloco-extract-";

/** Recipe installers' scratch at their first volume's root (`HOME`, `TMPDIR`, steamcmd): never backed up there. */
export const SCRATCH = ".alloco";

/** Destination for staging dirs whose merge rollback failed; never swept because it holds originals. */
export const unrestoredOf = (staging: string) =>
  `alloco-unrestored-${staging.slice(EXTRACT_PREFIX.length)}`;

const RESERVED_PREFIX = ".alloco-";
const LEFTOVER = /^\.alloco-(?:extract-.+|.+\.tmp)$/u;
const TEMPORARY = /^\.alloco-.+\.tmp$/u;

export const isReserved = (name: string) => name.startsWith(RESERVED_PREFIX);

export const inReserved = (path: string) => isReserved(path.split("/")[0] ?? "");

export const isTemporary = (name: string) => TEMPORARY.test(name);

/** Rolls back interrupted merges and deletes leftover `.alloco-*` root entries, sparing staging dirs with unrestored originals. */
export const sweep = (root: Root, context: MergeJournal.Recovery): number => {
  for (const name of NodeFS.readdirSync(fdPath(root.fd))) {
    const staging = MergeJournal.stagingOf(name, EXTRACT_PREFIX);
    if (staging !== undefined) MergeJournal.recover(root, staging, unrestoredOf(staging), context);
  }
  let swept = 0;
  for (const name of NodeFS.readdirSync(fdPath(root.fd))) {
    if (!LEFTOVER.test(name) || MergeJournal.takesKept(name, context.keep)) continue;
    root.removeAll(name);
    swept += 1;
  }
  return swept;
};
