/**
 * Seeds a fresh volume directly from a read-only `Type: image` mount via pinned roots.
 * Runs as root with `CAP_DAC_OVERRIDE` and `CAP_CHOWN` before hand-over, dropping setuid/setgid/sticky
 * bits and skipping sockets and devices.
 */
import * as NodeFS from "node:fs";

import { Checker, type Policy } from "./ArchiveChecker.ts";
import { at as fdAt, decodeUtf8, Root, walk, Writer } from "./SafeDirectoryTree.ts";
import type { SeedJob } from "./WorkerJobs.ts";
import { isMissing, reasonOf, Refused, withFootprint } from "./WorkerRefusals.ts";

const { S_IFMT, S_IFDIR, S_IFLNK } = NodeFS.constants;

// Linux MAXSYMLINKS limit.
const MAX_SYMLINK_HOPS = 40;

/** Resolves `path` (including symlinks) confined to `image`'s root; returns the image-relative path (`""` for root). */
export const resolveInImage = (image: Root, path: string): string => {
  const linkAt = (parts: ReadonlyArray<string>) => {
    const at = parts.join("/");
    if ((Number(image.lstat(at).mode) & S_IFMT) !== S_IFLNK) return undefined;
    return image.withParent(at, (dir, base) =>
      decodeUtf8(
        NodeFS.readlinkSync(fdAt(dir, base), "buffer"),
        at,
        "the symlink's target is not UTF-8",
      ),
    );
  };
  const resolved: Array<string> = [];
  const pending = path.split("/").toReversed();
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.pop() ?? "";
    if (part === "" || part === ".") continue;
    if (part === "..") {
      resolved.pop();
      continue;
    }
    resolved.push(part);
    const target = linkAt(resolved);
    if (target === undefined) continue;
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) throw new Refused(`${path}'s symlinks loop in the image`);
    resolved.pop();
    if (target.startsWith("/")) resolved.length = 0;
    pending.push(...target.split("/").toReversed());
  }
  return resolved.join("/");
};

export const seed = async (job: SeedJob) => {
  if (!job.path.startsWith("/")) throw new Error("the seed path must be absolute");
  if (job.path.includes("\0")) throw new Refused("the seed path holds a NUL byte");
  const image = Root.open(job.image);
  try {
    let found: string;
    try {
      found = resolveInImage(image, job.path);
      if ((Number(image.lstat(found).mode) & S_IFMT) !== S_IFDIR) {
        throw new Refused("the seed path is not a directory in the image");
      }
    } catch (error) {
      if (error instanceof Refused) throw error;
      if (isMissing(error) && job.optional) return { seeded: false };
      if (isMissing(error)) throw new Refused("the seed path is not in the image");
      throw new Refused(`the seed path cannot be read in the image: ${reasonOf(error)}`);
    }
    const volume = Root.open(job.volume);
    try {
      return await copy(image, found, volume, job);
    } finally {
      volume.close();
    }
  } finally {
    image.close();
  }
};

const copy = async (image: Root, dir: string, volume: Root, job: SeedJob) => {
  const policy: Policy = { base: job.volume, room: job.room };
  const checker = new Checker(policy);
  await walk(image, { dir }, ({ entry }) => {
    checker.add(entry);
  });
  checker.finish();
  volume.empty("");
  const writer = new Writer(volume, { chown: () => job.owner, stripAll: true });
  const landing = new Checker(policy);
  try {
    const skipped = await walk(image, { dir }, async ({ entry, contents }) => {
      const landed = landing.add(entry);
      if (landed !== undefined) await writer.write(landed, contents?.());
    });
    const footprint = landing.finish();
    writer.finish();
    return { seeded: true, footprint, skipped };
  } catch (error) {
    throw withFootprint(error, checker.footprint);
  }
};
