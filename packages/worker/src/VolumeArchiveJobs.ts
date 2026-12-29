/**
 * Backs up a volume to a zstd-compressed tar, and restores one from such a tar, a plain one (from
 * before compression) or an archive someone uploaded. Contents, modes, owners, symlinks, hard links
 * and FIFOs survive the round trip. Sockets, devices, ACLs and xattrs do not.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import { Checker } from "./ArchiveChecker.ts";
import { formatOf, land, readArchive } from "./Archives.ts";
import { compressed } from "./Codecs.ts";
import { STAGED_FILE } from "./FileModeBits.ts";
import { type Item, landingMode, READ_FILE, Root, walk, Writer } from "./SafeDirectoryTree.ts";
import { replay, snapshot } from "./Snapshot.ts";
import { type Take, tarOf } from "./Tar.ts";
import type { BackupJob, CheckJob, PackJob, RestoreJob } from "./WorkerJobs.ts";
import { named, Refused, Stopped } from "./WorkerRefusals.ts";

const outgrown = (bytes: number) =>
  new Refused(
    `The volume outgrew the ${bytes} bytes measured for its backup while it was copied. Try the backup again.`,
  );

const tooLongPaused = (bytes: number) =>
  new Refused(
    `The disk made no instant snapshot, and the volume holds more than the ${bytes / (1024 * 1024)} MiB that are copied while its servers are paused. Stop the server and back up the volume then.`,
  );

/** Leaves nothing at `path` if it fails. */
const archive = async (
  path: string,
  maxBytes: number | null,
  items: Iterable<Item> | AsyncIterable<Item>,
) => {
  const fd = NodeFS.openSync(path, "w", STAGED_FILE);
  try {
    await land(fd, compressed("zstd", tarOf(items)), { bytes: maxBytes, passed: outgrown });
  } catch (error) {
    NodeFS.rmSync(path, { force: true });
    throw named(path, error);
  } finally {
    NodeFS.closeSync(fd);
  }
};

/** Into a snapshot for `pack` if the job asks for one and the disk can clone, else the archive. */
export const backup = async (job: BackupJob) => {
  const root = new Root(job.volume);
  /** The volume's entries, checked as a restore will check them, up to `most` bytes of contents. */
  const items = function* (most: number | null, passed: (most: number) => Refused) {
    const checker = new Checker({ base: job.volume });
    const without = (name: string, stat: NodeFS.BigIntStats) =>
      job.leaveOut.includes(name) || (job.exclude.includes(name) && !stat.isDirectory());
    let contents = 0;
    for (const item of walk(root, { dir: "", without })) {
      checker.add(item.entry);
      contents += item.entry.size;
      if (most !== null && contents > most) throw passed(most);
      yield item;
    }
  };
  try {
    if (job.snapshot !== null && snapshot(job.snapshot, items(job.maxBytes, outgrown))) {
      return { snapshotted: true };
    }
    await archive(job.archive, job.maxBytes, items(job.maxReadBytes, tooLongPaused));
    return { snapshotted: false };
  } finally {
    root.close();
  }
};

export const pack = async (job: PackJob) => {
  await archive(job.archive, job.maxBytes, replay(job.snapshot));
  return {};
};

/** Reads the whole archive once, checking it, and returns its digest. `take` gets what lands. */
const pass = async (fd: number, job: CheckJob, take?: Take) => {
  const digest = NodeCrypto.createHash("sha256");
  const checker = new Checker({ base: job.volume, room: job.room, managed: job.exclude });
  const format = formatOf(fd);
  if (job.source === "backup" && format !== "zstd" && format !== "tar") {
    throw new Refused(`a backup is a zstd-compressed or plain tar, not ${format}`);
  }
  let entries = 0;
  await readArchive(
    fd,
    async (entry, contents) => {
      entries += 1;
      const landing = checker.add(entry);
      if (landing !== undefined) await take?.(landing, contents);
    },
    (chunk) => digest.update(chunk),
  );
  if (entries === 0) throw new Refused("the archive is empty");
  return digest.digest("hex");
};

const checked = async (job: CheckJob) => {
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(job.archive, READ_FILE);
    if (!NodeFS.fstatSync(fd).isFile()) throw new Refused("the archive is not a regular file");
    const sha256 = await pass(fd, job);
    if (job.sha256 !== "" && sha256 !== job.sha256) {
      throw new Refused("the archive is not the backup that was recorded");
    }
    return { fd, sha256 };
  } catch (error) {
    if (fd !== undefined) NodeFS.closeSync(fd);
    throw new Stopped(named("the archive", error), false);
  }
};

/** Checks an archive as its restore would, before anything stops for it. */
export const check = async (job: CheckJob) => {
  NodeFS.closeSync((await checked(job)).fd);
  return {};
};

/** The commands a restore runs. An empty `setfacl` skips the share group's ACLs. */
export const RESTORE_TOOLS = { setfacl: "setfacl", sync: "sync" };

const tool = (command: string, ...args: ReadonlyArray<string>) => {
  const ran = NodeChildProcess.spawnSync(command, args, { encoding: "utf8" });
  if (ran.error !== undefined) throw new Error(`${command}: ${ran.error.message}`);
  if (ran.status !== 0) {
    throw new Error(`${command}: exit ${ran.status}: ${ran.stderr}${ran.stdout}`.trim());
  }
  return ran.stdout;
};

const me = () => ({ uid: NodeProcess.geteuid?.() ?? 0, gid: NodeProcess.getegid?.() ?? 0 });

/**
 * Before a shared volume is emptied. Root has no `CAP_FOWNER` here, so it can delete others' files
 * in a sticky folder, and set the root's mode, only once it owns them.
 */
const takeOver = (volume: string) => {
  const { uid, gid } = me();
  const chown = ["chown", `${uid}:${gid}`];
  tool("chown", `${uid}:${gid}`, volume);
  tool(
    "find",
    volume,
    "-type",
    "d",
    "-perm",
    "-1000",
    "!",
    "-uid",
    `${uid}`,
    "-exec",
    ...chown,
    "{}",
    "+",
  );
};

type Shared = NonNullable<RestoreJob["shared"]>;

/** Gives the owner everything root still owns. */
const handBack = (volume: string, { ownerUid, shareGid }: Shared) => {
  tool("chown", "-Rh", `--from=${me().uid}`, `${ownerUid}:${shareGid}`, volume);
};

/** The mask of a plain file has no `x`, or the group would gain it where its owner has none. */
const shareAcls = (volume: string, setfacl: string, gid: number) => {
  const grant = (spec: string, ...which: ReadonlyArray<string>) =>
    tool("find", volume, ...which, "-exec", setfacl, "-m", spec, "--", "{}", "+");
  const file = ["!", "-type", "d", "!", "-type", "l"];
  grant(`g:${gid}:rwx,m::rwx,d:g:${gid}:rwx,d:m::rwx`, "-type", "d");
  grant(`g:${gid}:rwx,m::rwx`, ...file, "-perm", "/111");
  grant(`g:${gid}:rwx,m::rw-`, ...file, "!", "-perm", "/111");
};

/**
 * Checks the whole archive, empties the volume and extracts. Succeeds only once the volume is on
 * the disk, so the node never records a restore a power cut could still lose.
 */
export const restore = async (job: RestoreJob, tools = RESTORE_TOOLS) => {
  const { volume, shared } = job;
  const { fd, sha256 } = await checked(job);
  let mutated = false;
  try {
    if (shared === null) {
      const { uid } = me();
      // A server may have closed a folder to its own user, which could then not look inside it.
      const closed = ["-type", "d", "!", "-perm", "-700"];
      const opened = [...closed, "-exec", "chmod", "u+rwx", "{}", ";", "-printf", String.raw`\0`];
      const stop = ["!", "-uid", `${uid}`, "-print", "-quit"];
      // One that fails may have opened some first.
      mutated = true;
      const found = tool("find", volume, ...stop, "-o", ...opened);
      mutated = found.includes("\0");
      const foreign = found.replaceAll("\0", "").trim();
      if (foreign !== "") throw new Refused(`${foreign} is not owned by uid ${uid}`);
    }
    mutated = true;
    if (shared !== null) takeOver(volume);
    const root = new Root(volume);
    try {
      const rules = { backup: job.source === "backup", shared: shared !== null };
      const writer = new Writer(root, { mode: (entry) => landingMode(entry, rules) });
      /** Entries of a shared volume that belong to another server than its owner. */
      const others = new Map<string, number>();
      root.empty();
      const landed = await pass(fd, job, async (entry, contents) => {
        await writer.write(entry, contents);
        const own = entry.uid === 0 || entry.uid === shared?.ownerUid || entry.name === "";
        if (rules.backup && !own) others.set(entry.name, entry.uid);
      });
      if (landed !== sha256) throw new Refused("the archive changed while it was restored");
      writer.finish();
      if (shared !== null) {
        if (tools.setfacl !== "") shareAcls(volume, tools.setfacl, shared.shareGid);
        for (const [name, uid] of others) NodeFS.lchownSync(root.at(name), uid, shared.shareGid);
      }
    } finally {
      root.close();
    }
    if (shared !== null) handBack(volume, shared);
    tool(tools.sync, "-f", volume);
    return {};
  } catch (error) {
    if (shared !== null && mutated) {
      try {
        handBack(volume, shared);
      } catch {
        // What stays root's is what a retry takes over again.
      }
    }
    throw new Stopped(named(volume, error), mutated);
  } finally {
    NodeFS.closeSync(fd);
  }
};
