/** Packs files and folders beside the servers that use the volume. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { clean } from "./ArchiveChecker.ts";
import { writeArchive } from "./Archives.ts";
import { NEW_FILE } from "./FileModeBits.ts";
import { inReserved, sweep } from "./Leftovers.ts";
import { basename, CREATE_FILE, dirname, type Item, Root, walk } from "./SafeDirectoryTree.ts";
import type { CompressJob } from "./WorkerJobs.ts";
import { alreadyThere, errnoCode, named, onEntry, Refused, refused } from "./WorkerRefusals.ts";

interface Progress {
  readonly done: number;
  readonly total: number;
}

/** Says how much was read, at most once for each percent. */
const meterOf = (total: number, report: (progress: Progress) => void) => {
  let done = 0;
  let told = -1;
  return (bytes: number) => {
    // A file that grew since it was counted would otherwise pass the end.
    done = Math.min(done + bytes, total);
    const percent = total === 0 ? 100 : Math.floor((done / total) * 100);
    if (percent === told) return;
    told = percent;
    report({ done, total });
  };
};

const itemsOf = function* (root: Root, job: CompressJob, self?: number): Generator<Item> {
  // A tar stores a file with several names once. A zip has no links: each name is a file.
  const links = job.format === "zip" ? null : new Map<string, string>();
  const managed = new Set(job.exclude);
  for (const source of job.sources.map(clean)) {
    const parent = dirname(source);
    const without = (name: string, stat: NodeFS.BigIntStats) =>
      Number(stat.ino) === self || managed.has(parent === "" ? name : `${parent}/${name}`);
    yield* walk(root, { dir: source, as: basename(source), without, links });
  }
};

const checkPlaces = (root: Root, job: CompressJob, archive: string) => {
  if (job.sources.length === 0) throw new Refused("there is nothing to archive");
  for (const source of job.sources.map(clean)) {
    if (source === "") throw new Refused("the volume itself cannot be archived");
    if (job.exclude.includes(source)) throw refused(source, "managed files are left out");
    if (root.lstat(source) === undefined) throw refused(source, "it does not exist");
  }
  if (archive === "" || inReserved(archive)) throw refused(archive, "the name is reserved");
  const dir = dirname(archive);
  if (dir !== "" && root.lstat(dir)?.isDirectory() !== true) {
    throw refused(dir, "it is not a folder");
  }
  const there = root.lstat(archive);
  if (there?.isDirectory() === true) throw refused(archive, "it is a folder");
  if (there !== undefined && !job.replace) throw alreadyThere(`${archive} already exists`);
};

/** The archive takes its name only once it is whole. Aborting `stop` leaves nothing behind. */
export const compress = async (
  job: CompressJob,
  stop?: AbortSignal,
  report?: (progress: Progress) => void,
) => {
  const archive = clean(job.archive);
  const root = new Root(job.volume);
  try {
    sweep(root, job.exclude);
    checkPlaces(root, job, archive);
    let total = 0;
    for (const { entry } of report === undefined ? [] : itemsOf(root, job)) total += entry.size;
    const read = report === undefined ? undefined : meterOf(total, report);
    read?.(0);
    const temporary = `.alloco-pack-${NodeCrypto.randomBytes(8).toString("hex")}.tmp`;
    const fd = onEntry(archive, () => NodeFS.openSync(root.at(temporary), CREATE_FILE, NEW_FILE));
    try {
      const items = itemsOf(root, job, NodeFS.fstatSync(fd).ino);
      await writeArchive(fd, job.format, items, job.maxBytes, stop, read);
      // Nothing waits from here to the rename, so a stop never finds it done.
      stop?.throwIfAborted();
      root.rename(temporary, archive, job.replace ? "replace" : "keep");
      return {};
    } catch (error) {
      root.removeAll(temporary);
      if (errnoCode(error) === "EEXIST") throw alreadyThere(`${archive} already exists`);
      throw named(archive, error);
    } finally {
      NodeFS.closeSync(fd);
    }
  } finally {
    root.close();
  }
};
