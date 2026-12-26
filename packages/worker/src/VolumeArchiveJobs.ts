/**
 * Backs up a volume to a zstd-compressed USTAR/PAX tar and restores from one (plain tars are
 * backups from before compression), or from an uploaded archive of any format Files extracts
 * (plain, gzip, bzip2, xz or zstd tar, or zip). Preserves contents, modes, numeric owners,
 * symlinks, hard links, and FIFOs (recorded as headers only, never opened); skips sockets,
 * devices, ACLs, and xattrs, and the root entries a backup job leaves out. Validates every entry
 * against the restore policy. An upload lands owned by the volume's owner, special bits stripped,
 * every directory open to its owner.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import * as TarStream from "tar-stream";

import { Checker, type Entry, type Policy } from "./ArchiveChecker.ts";
import { bytesOf, compressed, decompressed, readDigesting, sniff } from "./Codecs.ts";
import { MAX_TRAILING_BYTES, readZip } from "./Extract.ts";
import { EXECUTE_ANY, O_PATH, OWNER_ALL, STAGED_FILE, STICKY } from "./FileModeBits.ts";
import { libc } from "./Libc.ts";
import {
  at,
  type Contents,
  errnoError,
  fdPath,
  type Item,
  join,
  type Owner,
  Root,
  walk,
  Writer,
} from "./SafeDirectoryTree.ts";
import { replay, snapshot } from "./Snapshot.ts";
import { headerOf, readTar, unreadable, writeEntry } from "./Tar.ts";
import type { BackupJob, CheckJob, PackJob, RestoreJob } from "./WorkerJobs.ts";
import {
  DiskFull,
  diskFullOf,
  type Footprint,
  isNoSpace,
  type Progress,
  reasonOf,
  Refused,
  Stopped,
} from "./WorkerRefusals.ts";

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, S_IFMT, S_IFREG, S_IFDIR, S_IFLNK } = NodeFS.constants;

const O_PATH_DIR = O_PATH | NodeFS.constants.O_DIRECTORY | O_NOFOLLOW;

const landingPolicy = (volume: string): Policy => ({ base: volume });

const outgrown = (maxBytes: number) =>
  new Refused(
    `The volume outgrew the ${maxBytes} bytes measured for its backup while it was copied. Try the backup again.`,
  );

const tooLongPaused = (maxBytes: number) =>
  new Refused(
    `The disk made no instant snapshot, and the volume holds more than the ${maxBytes / (1024 * 1024)} MiB that are copied while its servers are paused. Stop the server and back up the volume then.`,
  );

const writeAll = async (
  fd: number,
  source: AsyncIterable<Uint8Array>,
  maxBytes: number | null = null,
) => {
  let written = 0;
  for await (const chunk of source) {
    written += chunk.byteLength;
    if (maxBytes !== null && written > maxBytes) throw outgrown(maxBytes);
    let offset = 0;
    while (offset < chunk.byteLength) {
      offset += NodeFS.writeSync(fd, chunk, offset, chunk.byteLength - offset);
    }
  }
  NodeFS.fsyncSync(fd);
};

type Visit = (item: Item) => Promise<void>;

/**
 * Writes every item `produce` visits to a zstd-compressed tar at `path`, never more than
 * `maxBytes`. Leaves nothing at `path` if it fails.
 */
const archived = async <A>(
  path: string,
  maxBytes: number | null,
  produce: (visit: Visit) => Promise<A>,
): Promise<A> => {
  let out: number | undefined;
  try {
    out = NodeFS.openSync(path, "w", STAGED_FILE);
    const outFd = out;
    const pack = TarStream.pack();
    // `pack` may be destroyed by a sink read failure before `writing` starts pulling `bytesOf(pack)`.
    pack.on("error", () => undefined);
    let firstError: unknown;
    const fail = (error: unknown) => {
      if (firstError === undefined) firstError = error;
      pack.destroy();
      throw error;
    };
    const walking = (async () => {
      const produced = await produce(({ entry, contents }) =>
        writeEntry(pack, headerOf(entry, `./${entry.name}`, `./${entry.link}`), contents?.()),
      );
      pack.finalize();
      return produced;
    })().catch(fail);
    const writing = writeAll(outFd, compressed(bytesOf(pack), "zstd"), maxBytes).catch(fail);
    const [written, walked] = await Promise.allSettled([writing, walking]);
    if (firstError !== undefined) throw firstError;
    if (written.status === "rejected") throw written.reason;
    if (walked.status === "rejected") throw walked.reason;
    return walked.value;
  } catch (error) {
    if (out !== undefined) NodeFS.rmSync(path, { force: true });
    throw diskFullOf(path, error);
  } finally {
    if (out !== undefined) NodeFS.closeSync(out);
  }
};

/**
 * Backs the volume up: into a snapshot for `pack` if the job asks for one and the filesystem can
 * clone (`snapshotted`), otherwise straight into the archive.
 */
export const backup = async (job: BackupJob) => {
  const root = Root.open(job.volume);
  try {
    const options = { dir: "", exclude: new Set(job.exclude), leaveOut: new Set(job.leaveOut) };
    /** Walks the volume, up to `most` bytes of file contents. */
    const bounded = (checker: Checker, most: number | null, over: (most: number) => Refused) => {
      let contents = 0;
      return (visit: Visit) =>
        walk(root, options, async (item) => {
          checker.add(item.entry);
          contents += item.entry.size;
          if (most !== null && contents > most) throw over(most);
          await visit(item);
        });
    };
    const directory = job.snapshot;
    if (directory !== null) {
      const checker = new Checker(landingPolicy(job.volume));
      const skipped = await snapshot(directory, bounded(checker, job.maxBytes, outgrown)).catch(
        (error: unknown) => {
          throw diskFullOf(directory, error);
        },
      );
      if (skipped !== undefined) {
        return { footprint: checker.finish(), skipped, snapshotted: true };
      }
    }
    const checker = new Checker(landingPolicy(job.volume));
    const skipped = await archived(
      job.archive,
      job.maxBytes,
      bounded(checker, job.maxReadBytes, tooLongPaused),
    );
    return { footprint: checker.finish(), skipped, snapshotted: false };
  } finally {
    root.close();
  }
};

/** Archives a snapshot `backup` took; reads nothing else. */
export const pack = async (job: PackJob) => {
  await archived(job.archive, job.maxBytes, replay(job.snapshot));
  return {};
};

type Land = (entry: Entry, contents: Contents) => Promise<void>;

const formatOf = (fd: number) => {
  const head = Buffer.alloc(8);
  return sniff(head.subarray(0, NodeFS.readSync(fd, head, 0, head.length, 0)));
};

const drain = async (source: AsyncIterable<unknown>) => {
  for await (const _ of source) {
    // Read through for the digest only.
  }
};

/**
 * One read of the archive: checks every entry, hands `land` each as the checker says it lands
 * (managed ones and hard links to their data never do), and digests the file.
 */
const pass = async (fd: number, policy: Policy, source: CheckJob["source"], land?: Land) => {
  const digest = NodeCrypto.createHash("sha256");
  const checker = new Checker(policy);
  let entries = 0;
  const take: Land = async (entry, contents) => {
    entries += 1;
    const landing = checker.add(entry);
    if (land !== undefined && landing !== undefined) await land(landing, contents);
  };
  try {
    const format = formatOf(fd);
    if (source === "backup" && format !== "zstd" && format !== "tar") {
      throw new Refused(`a backup is a zstd-compressed or plain tar, not ${format}`);
    }
    if (format === "zip") {
      // A zip is read out of order, so it is digested in a read of its own.
      await drain(readDigesting(fd, digest));
      await readZip(fd, take).catch((error: unknown) => {
        throw unreadable(error);
      });
    } else {
      const tar = decompressed(readDigesting(fd, digest), format);
      await readTar(tar, take, { maxTrailingBytes: MAX_TRAILING_BYTES });
    }
    const footprint = checker.finish();
    if (entries === 0) throw new Refused("the archive is empty");
    return { footprint, sha256: digest.digest("hex") };
  } catch (error) {
    if (error instanceof DiskFull) error.footprint = checker.footprint;
    throw error;
  }
};

/** What a restore runs outside node: `setfacl` (`""` skips share ACLs) and `syncfs(2)`. */
export interface RestoreTools {
  readonly setfacl: string;
  readonly syncfs: (fd: number) => number;
}

export const RESTORE_TOOLS: RestoreTools = {
  setfacl: "setfacl",
  syncfs: (fd) => libc().syncfs(fd),
};

const openArchive = (path: string) => {
  let fd: number;
  try {
    fd = NodeFS.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    throw new Stopped(new Refused(`the archive cannot be opened: ${reasonOf(error)}`), false);
  }
  if ((NodeFS.fstatSync(fd).mode & S_IFMT) !== S_IFREG) {
    NodeFS.closeSync(fd);
    throw new Stopped(new Refused("the archive is not a regular file"), false);
  }
  return fd;
};

const policyOf = (job: CheckJob): Policy => ({
  ...landingPolicy(job.volume),
  room: job.room,
  managed: job.exclude,
});

/** A restore's first pass: the whole archive checked against the volume, and its digest. */
const checked = async (fd: number, job: CheckJob) => {
  const read = await pass(fd, policyOf(job), job.source).catch((error: unknown) => {
    throw new Stopped(error, false);
  });
  if (job.sha256 !== "" && read.sha256 !== job.sha256) {
    throw new Stopped(new Refused("the archive is not the backup that was recorded"), false);
  }
  return read;
};

/** Checks an archive as its restore would, before anything stops for it; reads nothing else. */
export const check = async (job: CheckJob) => {
  const fd = openArchive(job.archive);
  try {
    const { footprint } = await checked(fd, job);
    return { footprint };
  } finally {
    NodeFS.closeSync(fd);
  }
};

/**
 * Two-pass volume restore: validates the entire archive and its SHA-256 before emptying the
 * volume, then extracts via pinned directories and verifies the second pass read the same digest.
 * Succeeds only once `syncfs` flushed the volume's filesystem, so the host never records a
 * restore whose data a crash could still lose.
 */
export const restore = async (job: RestoreJob, tools: RestoreTools = RESTORE_TOOLS) => {
  const fd = openArchive(job.archive);
  try {
    const policy = policyOf(job);
    const read = await checked(fd, job);
    const root = Root.open(job.volume);
    try {
      const preflight: Progress = { mutated: false };
      try {
        if (job.shared === null) ownEverything(root, preflight);
        else rootTakesOver(root, preflight);
      } catch (error) {
        throw new Stopped(error, preflight.mutated);
      }
      return await replace(root, fd, job, policy, read, tools);
    } finally {
      root.close();
    }
  } finally {
    NodeFS.closeSync(fd);
  }
};

const replace = async (
  root: Root,
  fd: number,
  job: RestoreJob,
  policy: Policy,
  checked: { readonly footprint: Footprint; readonly sha256: string },
  tools: RestoreTools,
) => {
  const writer = writerFor(root, job.shared, job.source);
  let flushing: number | undefined;
  try {
    try {
      root.empty("");
    } catch (error) {
      throw diskFullOf(".", error);
    }
    // `syncfs` refuses `O_PATH` descriptors; emptying the root just read it, so this open works.
    flushing = NodeFS.openSync(fdPath(root.fd), O_RDONLY | NodeFS.constants.O_DIRECTORY);
    const landed = await pass(fd, policy, job.source, (entry, contents) =>
      writer.write(entry, contents),
    );
    if (landed.sha256 !== checked.sha256) {
      throw new Refused("the archive changed between its check and its extraction");
    }
    writer.finish();
    if (job.shared !== null) {
      if (tools.setfacl !== "") shareAcls(root, job.volume, tools.setfacl, job.shared.shareGid);
      writer.chownAll();
    }
    const errno = tools.syncfs(flushing);
    if (errno !== 0) throw flushFailure(errno);
    return { footprint: landed.footprint };
  } catch (error) {
    if (error instanceof DiskFull) error.footprint = checked.footprint;
    if (job.shared !== null) {
      handBack(root, { uid: job.shared.ownerUid, gid: job.shared.shareGid });
    }
    throw new Stopped(error, true);
  } finally {
    if (flushing !== undefined) NodeFS.closeSync(flushing);
  }
};

/** `syncfs(2)` reports writeback errors (`EIO`, `ENOSPC`, `EDQUOT`) the restore's writes hit. */
const flushFailure = (errno: number) => {
  const failed = errnoError(errno, "syncfs", "syncfs");
  const detail = `the restored volume could not be flushed to disk: ${reasonOf(failed)}`;
  return isNoSpace(failed) ? new DiskFull(detail) : new Error(detail);
};

const writerFor = (root: Root, shared: RestoreJob["shared"], source: RestoreJob["source"]) => {
  const uploaded = source === "upload";
  // An upload's modes come from another host: its owner can always enter what lands, as Files do.
  if (shared === null) {
    return new Writer(root, { applyRoot: true, stripAll: uploaded, ownerAccess: uploaded });
  }
  const owner = { uid: shared.ownerUid, gid: shared.shareGid };
  return new Writer(root, {
    applyRoot: true,
    shared: true,
    stripAll: uploaded,
    ownerAccess: uploaded,
    deferredOwner: owner,
    // An upload's owners mean nothing on this host: root never chowns to them.
    chown: (entry) =>
      uploaded || entry.name === "" || entry.uid === 0 || entry.uid === shared.ownerUid
        ? owner
        : { uid: entry.uid, gid: shared.shareGid },
  });
};

const eachEntry = (
  root: Root,
  visit: (dir: number, base: Buffer, rel: string, stat: NodeFS.Stats) => void,
) => {
  const walkDir = (fd: number, rel: string) => {
    for (const base of NodeFS.readdirSync(fdPath(fd), { encoding: "buffer" })) {
      const name = join(rel, base.toString("utf8"));
      const stat = NodeFS.lstatSync(at(fd, base));
      visit(fd, base, name, stat);
      if ((stat.mode & S_IFMT) !== S_IFDIR) continue;
      const child = NodeFS.openSync(at(fd, base), O_PATH_DIR);
      try {
        walkDir(child, name);
      } finally {
        NodeFS.closeSync(child);
      }
    }
  };
  walkDir(root.fd, "");
};

// Verify the non-root volume owner owns every entry before emptying, and ensure owner dirs are rwx.
/** Gives the owner every right on each directory; each `chmod` marks `progress` mutated. */
const ownEverything = (root: Root, progress: Progress) => {
  const uid = NodeProcess.getuid?.() ?? 0;
  const top = NodeFS.fstatSync(root.fd);
  const check = (rel: string, stat: NodeFS.Stats) => {
    if (stat.uid !== uid) throw new Refused(`${rel === "" ? "." : rel} is not owned by uid ${uid}`);
  };
  const chmod = (fd: number, mode: number) => {
    NodeFS.chmodSync(fdPath(fd), (mode | OWNER_ALL) & ~S_IFMT);
    progress.mutated = true;
  };
  check("", top);
  if ((top.mode & OWNER_ALL) !== OWNER_ALL) chmod(root.fd, top.mode);
  const fixDirs = (fd: number, rel: string) => {
    for (const base of NodeFS.readdirSync(fdPath(fd), { encoding: "buffer" })) {
      const name = join(rel, base.toString("utf8"));
      const stat = NodeFS.lstatSync(at(fd, base));
      check(name, stat);
      if ((stat.mode & S_IFMT) !== S_IFDIR) continue;
      const pinned = NodeFS.openSync(at(fd, base), O_PATH_DIR);
      try {
        if ((stat.mode & OWNER_ALL) !== OWNER_ALL) chmod(pinned, stat.mode);
        fixDirs(pinned, name);
      } finally {
        NodeFS.closeSync(pinned);
      }
    }
  };
  fixDirs(root.fd, "");
};

interface Taken {
  readonly fd: number;
  readonly owner: Owner;
}

// Temporarily chown the volume root and non-root sticky dirs to root (without CAP_FOWNER, only the
// owner can set dir times or unlink others' files in sticky dirs); restored by `chownAll`/`handBack`.
const rootTakesOver = (root: Root, progress: Progress) => {
  const taken: Array<Taken> = [];
  const take = (fd: number, uid: number, gid: number) => {
    const stat = NodeFS.fstatSync(fd);
    NodeFS.chownSync(fdPath(fd), uid, gid);
    taken.push({ fd, owner: { uid: stat.uid, gid: stat.gid } });
  };
  const opened: Array<number> = [];
  try {
    take(root.fd, NodeProcess.geteuid?.() ?? 0, NodeProcess.getegid?.() ?? 0);
    eachEntry(root, (dir, base, _rel, stat) => {
      if ((stat.mode & S_IFMT) !== S_IFDIR || (stat.mode & STICKY) === 0 || stat.uid === 0) return;
      const fd = NodeFS.openSync(at(dir, base), O_PATH_DIR);
      opened.push(fd);
      take(fd, 0, 0);
    });
  } catch (error) {
    for (const { fd, owner } of taken.toReversed()) {
      try {
        NodeFS.chownSync(fdPath(fd), owner.uid, owner.gid);
      } catch {
        // The failure reported is the one that stopped the take-over; this one left it changed.
        progress.mutated = true;
      }
    }
    throw error;
  } finally {
    for (const fd of opened) NodeFS.closeSync(fd);
  }
};

const handBack = (root: Root, owner: Owner) => {
  const give = (chown: () => void, uid: number) => {
    if (uid !== 0) return;
    try {
      chown();
    } catch {
      // As far as it can: what stays root's is what a retry takes over again.
    }
  };
  try {
    // Use `chown` (not `lchown`) on `/proc/self/fd/<fd>` to target the pinned directory, not the proc symlink.
    give(
      () => NodeFS.chownSync(fdPath(root.fd), owner.uid, owner.gid),
      NodeFS.fstatSync(root.fd).uid,
    );
    eachEntry(root, (dir, base, _rel, stat) =>
      give(() => NodeFS.lchownSync(at(dir, base), owner.uid, owner.gid), stat.uid),
    );
  } catch {
    // As far as it can.
  }
};

const ACL_BATCH = 256;

// Apply share-group ACLs without letting `setfacl -m g::rwX` promote non-executable files whose parent default ACL left a masked `x`.
const shareAcls = (root: Root, volume: string, setfacl: string, gid: number) => {
  const specs = {
    dirs: `g:${gid}:rwx,m::rwx,d:g:${gid}:rwx,d:m::rwx`,
    exec: `g:${gid}:rwx,m::rwx`,
    plain: `g:${gid}:rwx,m::rw-`,
  };
  const batches: Record<keyof typeof specs, Array<string>> = { dirs: [], exec: [], plain: [] };
  const run = (kind: keyof typeof specs) => {
    const paths = batches[kind];
    if (paths.length === 0) return;
    const ran = NodeChildProcess.spawnSync(setfacl, ["-m", specs[kind], "--", ...paths], {
      encoding: "utf8",
    });
    batches[kind] = [];
    if (ran.error !== undefined) throw new Error(`setfacl: ${ran.error.message}`);
    if (ran.status !== 0)
      throw new Error(`setfacl: exit ${ran.status}: ${ran.stderr}${ran.stdout}`);
  };
  const push = (kind: keyof typeof specs, path: string) => {
    batches[kind].push(path);
    if (batches[kind].length >= ACL_BATCH) run(kind);
  };
  push("dirs", volume);
  eachEntry(root, (_dir, _base, rel, stat) => {
    const type = stat.mode & S_IFMT;
    if (type === S_IFLNK) return;
    const path = join(volume, rel);
    if (type === S_IFDIR) push("dirs", path);
    else push((stat.mode & EXECUTE_ANY) === 0 ? "plain" : "exec", path);
  });
  run("dirs");
  run("exec");
  run("plain");
};
