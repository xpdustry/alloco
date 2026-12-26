/**
 * Manages the reserved `.alloco-*` root entries that interrupted file jobs leave behind. The name
 * alone decides: a container can create any of them, so nothing inside is read or trusted.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import { RENAME_NOREPLACE } from "./Libc.ts";
import { fdPath, type Root } from "./SafeDirectoryTree.ts";
import { errnoCode, reasonOf } from "./WorkerRefusals.ts";

/** An extraction's staging while it holds only new files: the sweep deletes it. */
export const EXTRACT_PREFIX = ".alloco-extract-";

/** The same staging once it may hold originals: the sweep only moves it where people see it. */
const MERGE_PREFIX = ".alloco-merge-";

export const mergingOf = (staging: string) =>
  `${MERGE_PREFIX}${staging.slice(EXTRACT_PREFIX.length)}`;

export const UNRESTORED_PREFIX = "alloco-unrestored-";

/** Recipe installers' scratch at their first volume's root (`HOME`, `TMPDIR`, steamcmd): never backed up there. */
export const SCRATCH = ".alloco";

const RESERVED_PREFIX = ".alloco-";
const LEFTOVER = /^\.alloco-(?:extract-.+|.+\.tmp)$/u;
const TEMPORARY = /^\.alloco-.+\.tmp$/u;

export const isReserved = (name: string) => name.startsWith(RESERVED_PREFIX);

export const inReserved = (path: string) => isReserved(path.split("/")[0] ?? "");

export const isTemporary = (name: string) => TEMPORARY.test(name);

export type Rename = (from: string, to: string, flags: number) => void;

const NAME_ATTEMPTS = 8;

/** Moves a staging that may hold originals to a visible name nothing has taken, and returns it. */
export const setAside = (merging: string, rename: Rename): string => {
  const visible = `${UNRESTORED_PREFIX}${merging.slice(MERGE_PREFIX.length)}`;
  for (let attempt = 0; ; attempt += 1) {
    const name =
      attempt === 0 ? visible : `${visible}-${NodeCrypto.randomBytes(4).toString("hex")}`;
    try {
      rename(merging, name, RENAME_NOREPLACE);
      return name;
    } catch (error) {
      if (errnoCode(error) !== "EEXIST" || attempt === NAME_ATTEMPTS) throw error;
    }
  }
};

const isKept = (name: string, keep: ReadonlyArray<string>) =>
  keep.some((kept) => kept === name || kept.startsWith(`${name}/`));

/** Clears what interrupted jobs left. An entry it cannot clear stays, and never fails the job. */
export const sweep = (root: Root, keep: ReadonlyArray<string>) => {
  for (const name of NodeFS.readdirSync(fdPath(root.fd))) {
    if (isKept(name, keep)) continue;
    try {
      if (name.startsWith(MERGE_PREFIX)) {
        setAside(name, (from, to, flags) => root.rename(from, to, flags));
      } else if (LEFTOVER.test(name)) root.removeAll(name);
    } catch (error) {
      NodeProcess.stderr.write(`${name} was left in place: ${reasonOf(error)}\n`);
    }
  }
};
