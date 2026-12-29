/** Unpacks an archive into a staging folder at the volume's root, then moves it where it goes. */
import * as NodeFS from "node:fs";

import { Checker, clean } from "./ArchiveChecker.ts";
import { readArchive } from "./Archives.ts";
import { STAGED_DIR } from "./FileModeBits.ts";
import { EXTRACT_PREFIX, inReserved, sweep, UNRESTORED_PREFIX } from "./Leftovers.ts";
import { join, landingMode, READ_FILE, Root, Writer } from "./SafeDirectoryTree.ts";
import type { ExtractJob } from "./WorkerJobs.ts";
import {
  alreadyThere,
  errnoCode,
  named,
  onEntry,
  reasonOf,
  Refused,
  refused,
} from "./WorkerRefusals.ts";

interface Move {
  readonly name: string;
  readonly taken: "swap" | "keep";
}

/** What to move from `staging` to `into`, found before anything moves. Folders there are merged. */
const plan = function* (root: Root, staging: string, into: string, rel = ""): Generator<Move> {
  const target = join(into, rel);
  onEntry(target, () =>
    NodeFS.accessSync(`${root.at(target)}/`, NodeFS.constants.W_OK | NodeFS.constants.X_OK),
  );
  for (const base of root.list(join(staging, rel))) {
    const name = join(rel, base);
    const there = root.lstat(join(into, name));
    if (there === undefined) yield { name, taken: "keep" };
    else if (!there.isDirectory()) yield { name, taken: "swap" };
    else if (root.lstat(join(staging, name))?.isDirectory() !== true) {
      throw refused(name, "a folder is already there");
    } else yield* plan(root, staging, into, name);
  }
};

const conflict = (entries: number) =>
  alreadyThere(`${entries} of the archive's entries already exist`, entries);

/**
 * Each move is one rename, so a file is the old one or the new one, never half of either. What is
 * replaced goes to the folder the new one came from, and comes back if a later move fails. That
 * folder has a name nothing sweeps, and stays when something could not come back.
 */
const merge = (root: Root, staging: string, into: string, replace: boolean) => {
  const moves = [...plan(root, staging, into)];
  const taken = moves.filter((move) => move.taken === "swap").length;
  if (taken > 0 && !replace) throw conflict(taken);
  let from = staging;
  if (taken > 0) {
    from = `${UNRESTORED_PREFIX}${staging.slice(EXTRACT_PREFIX.length)}`;
    while (root.lstat(from) !== undefined) from = `${from}-2`;
    root.rename(staging, from, "keep");
  }
  const done: Array<Move> = [];
  try {
    for (const move of moves) {
      root.rename(join(from, move.name), join(into, move.name), move.taken);
      done.push(move);
    }
  } catch (error) {
    const failed = moves[done.length]?.name ?? "";
    const stuck = done.toReversed().filter((move) => {
      try {
        root.rename(join(into, move.name), join(from, move.name), move.taken);
        return false;
      } catch {
        return true;
      }
    });
    const swapped = stuck.filter((move) => move.taken === "swap");
    if (swapped.length > 0) {
      const names = swapped.map(({ name }) => name).join(", ");
      throw new Error(
        `${failed}: ${reasonOf(error)}. The files replaced stay in ${from}: ${names}`,
      );
    }
    root.removeAll(from);
    throw errnoCode(error) === "EEXIST" ? conflict(1) : named(failed, error);
  }
  root.removeAll(from);
};

const unpack = async (root: Root, fd: number, into: string, job: ExtractJob) => {
  const { staging } = job;
  const inside = into === "" ? "" : `${into}/`;
  const checker = new Checker({
    base: join(job.volume, into),
    room: job.room,
    managed: job.exclude.flatMap((path) =>
      path.startsWith(inside) ? [path.slice(inside.length)] : [],
    ),
    ...(into === "" ? { reserved: inReserved } : {}),
  });
  const rules = { backup: false, shared: job.shared };
  const writer = new Writer(root, { into: staging, mode: (entry) => landingMode(entry, rules) });
  onEntry(staging, () => NodeFS.mkdirSync(root.at(staging), { mode: STAGED_DIR }));
  try {
    await readArchive(fd, async (entry, contents) => {
      const landing = checker.add(entry);
      if (landing !== undefined) await writer.write(landing, contents);
    });
    if (checker.isEmpty) throw new Refused("the archive is empty");
    writer.finish();
    merge(root, staging, into, job.replace);
  } finally {
    root.removeAll(staging);
  }
};

export const extract = async (job: ExtractJob) => {
  if (!job.staging.startsWith(EXTRACT_PREFIX) || job.staging.includes("/")) {
    throw new Error(`the job needs a staging name starting with ${EXTRACT_PREFIX}`);
  }
  const archive = clean(job.archive);
  const into = clean(job.into);
  if (inReserved(into)) throw refused(into, "the name is reserved for alloco");
  const root = new Root(job.volume);
  try {
    sweep(root, job.exclude);
    if (root.lstat(archive)?.isFile() !== true) {
      throw new Refused("the archive is not a regular file");
    }
    if (into !== "" && root.lstat(into)?.isDirectory() !== true) {
      throw new Refused("the destination is not a folder");
    }
    const fd = onEntry(archive, () => NodeFS.openSync(root.at(archive), READ_FILE));
    try {
      await unpack(root, fd, into, job);
      return {};
    } finally {
      NodeFS.closeSync(fd);
    }
  } finally {
    root.close();
  }
};
