/** File rename (`RENAME_NOREPLACE`) and recursive removal for Files jobs. */
import { clean } from "./ArchiveChecker.ts";
import { inReserved, sweep } from "./Leftovers.ts";
import { RENAME_NOREPLACE } from "./Libc.ts";
import { Root } from "./SafeDirectoryTree.ts";
import type { RemoveJob, RenameJob } from "./WorkerJobs.ts";
import {
  errnoCode,
  Exists,
  isMissing,
  Missing,
  reasonOf,
  Refused,
  refused,
} from "./WorkerRefusals.ts";

const entryPath = (path: string, what: string) => {
  const cleaned = clean(path);
  if (typeof cleaned !== "string") throw cleaned;
  if (cleaned === "") throw new Refused(`the ${what} is the volume itself`);
  if (inReserved(cleaned)) {
    throw refused(cleaned, "the name is reserved for alloco's own files");
  }
  return cleaned;
};

const verdictOf = (name: string, error: unknown): unknown => {
  switch (errnoCode(error) ?? "") {
    case "EEXIST":
      return new Exists(`${name} already exists`);
    case "EACCES":
    case "EPERM":
      return refused(name, "permission denied");
    case "EINVAL":
      return refused(name, "a directory cannot move into itself");
    case "EBUSY":
      return refused(name, `it is in use: ${reasonOf(error)}`);
    default:
      return isMissing(error) ? new Missing(`${name} does not exist`) : error;
  }
};

const inVolume = <A>(job: RenameJob | RemoveJob, key: Buffer, use: (root: Root) => A): A => {
  const root = Root.open(job.volume);
  try {
    sweep(root, { key, keep: job.exclude });
    return use(root);
  } finally {
    root.close();
  }
};

export const rename = (job: RenameJob, key: Buffer) => {
  const from = entryPath(job.from, "source");
  const to = entryPath(job.to, "target");
  return inVolume(job, key, (root) => {
    try {
      root.rename(from, to, RENAME_NOREPLACE);
    } catch (error) {
      throw verdictOf(errnoCode(error) === "EEXIST" ? to : from, error);
    }
    return {};
  });
};

export const remove = (job: RemoveJob, key: Buffer) => {
  const path = entryPath(job.path, "path");
  return inVolume(job, key, (root) => {
    try {
      root.removeAll(path);
    } catch (error) {
      throw verdictOf(path, error);
    }
    return {};
  });
};
