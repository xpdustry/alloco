/**
 * Backs up a volume to a zstd-compressed USTAR/PAX tar and restores from one, or from a plain tar
 * as backups before compression were. Preserves contents, modes,
 * numeric owners, symlinks, hard links, and FIFOs (recorded as headers only, never opened); skips
 * sockets, devices, ACLs, and xattrs, and the root entries a backup job leaves out. Validates
 * every backup entry against the restore policy.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import * as TarStream from "tar-stream";

import { Checker, type Entry, type Policy } from "./Check.ts";
import { bytesOf, compressed, decompressed, readDigesting, sniff } from "./Codecs.ts";
import type { BackupJob, RestoreJob } from "./Jobs.ts";
import { libc } from "./Libc.ts";
import { EXECUTE_ANY, O_PATH, OWNER_ALL, STAGED_FILE, STICKY } from "./Modes.ts";
import {
  DiskFull,
  diskFullOf,
  type Footprint,
  isNoSpace,
  reasonOf,
  Refused,
  Stopped,
} from "./Refusals.ts";
import { headerOf, readTar, writeEntry } from "./Tar.ts";
import { at, errnoError, fdPath, join, type Owner, Root, walk, Writer } from "./Tree.ts";

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, S_IFMT, S_IFREG, S_IFDIR, S_IFLNK } = NodeFS.constants;

const O_PATH_DIR = O_PATH | NodeFS.constants.O_DIRECTORY | O_NOFOLLOW;

const landingPolicy = (volume: string): Policy => ({ base: volume });

const writeAll = async (
  fd: number,
  source: AsyncIterable<Uint8Array>,
  maxBytes: number | null = null,
) => {
  let written = 0;
  for await (const chunk of source) {
    written += chunk.byteLength;
    if (maxBytes !== null && written > maxBytes) {
      throw new Refused(
        `The volume outgrew the ${maxBytes} bytes measured for its backup while it was copied. Try the backup again.`,
      );
    }
    let offset = 0;
    while (offset < chunk.byteLength) {
      offset += NodeFS.writeSync(fd, chunk, offset, chunk.byteLength - offset);
    }
  }
  NodeFS.fsyncSync(fd);
};

const excluded = (exclude: ReadonlySet<string>, entry: Entry) =>
  entry.kind !== "directory" &&
  (exclude.has(entry.name) || (entry.kind === "hard link" && exclude.has(entry.link)));

export const backup = async (job: BackupJob) => {
  const root = Root.open(job.volume);
  let out: number | undefined;
  try {
    out = NodeFS.openSync(job.archive, "w", STAGED_FILE);
    const outFd = out;
    const pack = TarStream.pack();
    // `pack` may be destroyed by a sink read failure before `writing` starts pulling `bytesOf(pack)`.
    pack.on("error", () => undefined);
    const checker = new Checker(landingPolicy(job.volume));
    let firstError: unknown;
    const fail = (error: unknown) => {
      if (firstError === undefined) firstError = error;
      pack.destroy();
      throw error;
    };
    const walking = (async () => {
      const exclude = new Set(job.exclude);
      const options = { dir: "", exclude, leaveOut: new Set(job.leaveOut) };
      const skipped = await walk(root, options, async ({ entry, contents }) => {
        checker.add(entry);
        await writeEntry(pack, headerOf(entry, `./${entry.name}`, `./${entry.link}`), contents?.());
      });
      pack.finalize();
      return skipped;
    })().catch(fail);
    const writing = writeAll(outFd, compressed(bytesOf(pack), "zstd"), job.maxBytes).catch(fail);
    const [written, walked] = await Promise.allSettled([writing, walking]);
    if (firstError !== undefined) throw firstError;
    if (written.status === "rejected") throw written.reason;
    if (walked.status === "rejected") throw walked.reason;
    return { footprint: checker.finish(), skipped: walked.value };
  } catch (error) {
    if (out !== undefined) NodeFS.rmSync(job.archive, { force: true });
    throw diskFullOf(job.archive, error);
  } finally {
    if (out !== undefined) NodeFS.closeSync(out);
    root.close();
  }
};

type Land = (entry: Entry, contents: AsyncIterable<Uint8Array>) => Promise<void>;

/** A backup is a zstd-compressed tar, or a plain one from before backups were compressed. */
const formatOf = (fd: number) => {
  const head = Buffer.alloc(8);
  const format = sniff(head.subarray(0, NodeFS.readSync(fd, head, 0, head.length, 0)));
  if (format !== "zstd" && format !== "tar") {
    throw new Refused(`the archive is ${format}, not a backup's tar or zstd-compressed tar`);
  }
  return format;
};

const pass = async (fd: number, policy: Policy, land?: Land) => {
  const digest = NodeCrypto.createHash("sha256");
  const checker = new Checker(policy);
  try {
    const tar = decompressed(readDigesting(fd, digest), formatOf(fd));
    const entries = await readTar(tar, async (entry, contents) => {
      checker.add(entry);
      if (land !== undefined) await land(entry, contents);
    });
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

/**
 * Two-pass volume restore: validates the entire archive and its SHA-256 before emptying the
 * volume, then extracts via pinned directories and verifies the second pass read the same digest.
 * Succeeds only once `syncfs` flushed the volume's filesystem, so the host never records a
 * restore whose data a crash could still lose.
 */
export const restore = async (job: RestoreJob, tools: RestoreTools = RESTORE_TOOLS) => {
  let fd: number;
  try {
    fd = NodeFS.openSync(job.archive, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    throw new Refused(`the archive cannot be opened: ${reasonOf(error)}`);
  }
  try {
    if ((NodeFS.fstatSync(fd).mode & S_IFMT) !== S_IFREG) {
      throw new Refused("the archive is not a regular file");
    }
    const policy: Policy = { ...landingPolicy(job.volume), room: job.room };
    const checked = await pass(fd, policy).catch((error: unknown) => {
      throw new Stopped(error, false);
    });
    if (job.sha256 !== "" && checked.sha256 !== job.sha256) {
      throw new Stopped(new Refused("the archive is not the backup that was recorded"), false);
    }
    const root = Root.open(job.volume);
    try {
      try {
        if (job.shared === null) ownEverything(root);
        else rootTakesOver(root);
      } catch (error) {
        throw new Stopped(error, false);
      }
      return await replace(root, fd, job, policy, checked, tools);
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
  const writer = writerFor(root, job.shared);
  let flushing: number | undefined;
  try {
    try {
      root.empty("");
    } catch (error) {
      throw diskFullOf(".", error);
    }
    // `syncfs` refuses `O_PATH` descriptors; emptying the root just read it, so this open works.
    flushing = NodeFS.openSync(fdPath(root.fd), O_RDONLY | NodeFS.constants.O_DIRECTORY);
    const exclude = new Set(job.exclude);
    const landed = await pass(fd, policy, (entry, contents) =>
      excluded(exclude, entry) ? Promise.resolve() : writer.write(entry, contents),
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

const writerFor = (root: Root, shared: RestoreJob["shared"]) => {
  if (shared === null) return new Writer(root, { applyRoot: true });
  const owner = { uid: shared.ownerUid, gid: shared.shareGid };
  return new Writer(root, {
    applyRoot: true,
    shared: true,
    deferredOwner: owner,
    chown: (entry) =>
      entry.name === "" || entry.uid === 0 || entry.uid === shared.ownerUid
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
const ownEverything = (root: Root) => {
  const uid = NodeProcess.getuid?.() ?? 0;
  const top = NodeFS.fstatSync(root.fd);
  const check = (rel: string, stat: NodeFS.Stats) => {
    if (stat.uid !== uid) throw new Refused(`${rel === "" ? "." : rel} is not owned by uid ${uid}`);
  };
  check("", top);
  if ((top.mode & OWNER_ALL) !== OWNER_ALL) {
    NodeFS.chmodSync(fdPath(root.fd), (top.mode | OWNER_ALL) & ~S_IFMT);
  }
  const fixDirs = (fd: number, rel: string) => {
    for (const base of NodeFS.readdirSync(fdPath(fd), { encoding: "buffer" })) {
      const name = join(rel, base.toString("utf8"));
      const stat = NodeFS.lstatSync(at(fd, base));
      check(name, stat);
      if ((stat.mode & S_IFMT) !== S_IFDIR) continue;
      const pinned = NodeFS.openSync(at(fd, base), O_PATH_DIR);
      try {
        if ((stat.mode & OWNER_ALL) !== OWNER_ALL) {
          NodeFS.chmodSync(fdPath(pinned), (stat.mode | OWNER_ALL) & ~S_IFMT);
        }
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
const rootTakesOver = (root: Root) => {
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
        // Best effort: the failure being reported is the one that stopped the take-over.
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
