/** Names alloco keeps to itself at a volume's root. A server can take them too: nothing in them is trusted. */
import * as NodeProcess from "node:process";

import type { Root } from "./SafeDirectoryTree.ts";
import { reasonOf } from "./WorkerRefusals.ts";

export const EXTRACT_PREFIX = ".alloco-extract-";

/** A folder a person finds: replaced files an extraction could not put back. Nothing removes it. */
export const UNRESTORED_PREFIX = "alloco-unrestored-";

/** Where recipe installers work, at their first volume's root. Never backed up there. */
export const SCRATCH = ".alloco";

export const inReserved = (path: string) => path.startsWith(".alloco-");

export const isTemporary = (name: string) => /^\.alloco-.+\.tmp$/u.test(name);

/** Removes what interrupted jobs left, except above a file in `keep`. Never fails the job. */
export const sweep = (root: Root, keep: ReadonlyArray<string>) => {
  for (const name of root.list("")) {
    if (!name.startsWith(EXTRACT_PREFIX) && !isTemporary(name)) continue;
    if (keep.some((kept) => kept === name || kept.startsWith(`${name}/`))) continue;
    try {
      root.removeAll(name);
    } catch (error) {
      NodeProcess.stderr.write(`${name} was left in place: ${reasonOf(error)}\n`);
    }
  }
};
