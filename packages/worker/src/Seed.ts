/** Copies a folder of an image, mounted read-only, into a fresh volume. */
import * as NodeFS from "node:fs";

import { Checker } from "./ArchiveChecker.ts";
import { O_PATH } from "./FileModeBits.ts";
import { openInRoot } from "./Libc.ts";
import { contentsOf, fdPath, landingMode, Root, walk, Writer } from "./SafeDirectoryTree.ts";
import type { SeedJob } from "./WorkerJobs.ts";
import { isMissing, reasonOf, Refused } from "./WorkerRefusals.ts";

/** The folder at `path` in the image, `undefined` when nothing is there. */
const sourceOf = (job: SeedJob): Root | undefined => {
  const image = new Root(job.image);
  try {
    const fd = openInRoot(image.fd, job.path, O_PATH);
    try {
      if (!NodeFS.fstatSync(fd).isDirectory()) {
        throw new Refused("the seed path is not a folder in the image");
      }
      return new Root(fdPath(fd));
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch (error) {
    if (isMissing(error)) return undefined;
    if (error instanceof Refused) throw error;
    throw new Refused(`the seed path cannot be read in the image: ${reasonOf(error)}`);
  } finally {
    image.close();
  }
};

export const seed = async (job: SeedJob) => {
  if (!job.path.startsWith("/")) throw new Error("the seed path must be absolute");
  const source = sourceOf(job);
  if (source === undefined) {
    if (job.optional) return { seeded: false };
    throw new Refused("the seed path is not in the image");
  }
  const volume = new Root(job.volume);
  try {
    // All of it is checked before the volume is emptied.
    const checker = new Checker({ base: job.volume, room: job.room });
    for (const { entry } of walk(source, { dir: "" })) checker.add(entry);
    volume.empty();
    const rules = { backup: false, shared: false };
    const writer = new Writer(volume, {
      mode: (entry) => landingMode(entry, rules),
      owner: job.owner,
    });
    for (const item of walk(source, { dir: "" })) {
      if (item.entry.name !== "") await writer.write(item.entry, contentsOf(item));
    }
    writer.finish();
    return { seeded: true };
  } finally {
    volume.close();
    source.close();
  }
};
