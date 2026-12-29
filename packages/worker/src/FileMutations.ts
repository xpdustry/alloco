/** Renames and removes files beside the servers that use the volume. */
import { clean } from "./ArchiveChecker.ts";
import { inReserved, sweep } from "./Leftovers.ts";
import { Root } from "./SafeDirectoryTree.ts";
import type { RemoveJob, RenameJob } from "./WorkerJobs.ts";
import { alreadyThere, errnoCode, isMissing, named, Refused, refused } from "./WorkerRefusals.ts";

const entryPath = (path: string) => {
  const cleaned = clean(path);
  if (cleaned === "") throw new Refused("the path is the volume itself");
  if (inReserved(cleaned)) throw refused(cleaned, "the name is reserved for alloco");
  return cleaned;
};

const inVolume = (job: RenameJob | RemoveJob, name: string, change: (root: Root) => void) => {
  const root = new Root(job.volume);
  try {
    sweep(root, job.exclude);
    change(root);
    return {};
  } catch (error) {
    if (isMissing(error)) throw new Refused(`${name} does not exist`, { missing: true });
    if (errnoCode(error) === "EEXIST") throw alreadyThere("the target already exists");
    if (errnoCode(error) === "EINVAL") throw refused(name, "a folder cannot move into itself");
    throw named(name, error);
  } finally {
    root.close();
  }
};

export const rename = (job: RenameJob) => {
  const from = entryPath(job.from);
  const to = entryPath(job.to);
  return inVolume(job, from, (root) => root.rename(from, to, "keep"));
};

export const remove = (job: RemoveJob) => {
  const path = entryPath(job.path);
  return inVolume(job, path, (root) => root.removeAll(path));
};
