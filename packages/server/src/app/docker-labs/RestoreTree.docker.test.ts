/**
 * A shared volume's whole tree through a real backup and restore: two servers of the share group
 * (uid 1000, the owner, and uid 2001) leave hard links, every kind of symlink, a sparse file,
 * private and executable modes and odd names, all made in their containers over the engine
 * volume. After the volume is wrecked and restored, every entry is compared with what it was:
 * type, size, contents, link target, which names share an inode, its owner's uid, and its owner
 * and other permission bits; the share group owns everything and may read and write it.
 */
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";

import { Backups } from "#lifecycle/Backups.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { signedIn, volumeIn } from "../TestNode.ts";
import * as Lab from "./Lab.ts";

const SHARE_GID = 2000;

/** Mode, owner and ACL of `/v/world/region`, in a stable order. */
const SHARING_ACL = [
  "find /v/world/region -maxdepth 0 | while IFS= read -r path; do",
  '  stat -c "%n %a %u:%g" "$path"',
  '  getfacl -cp "$path" 2>/dev/null | grep -v "^$"',
  "done",
].join("\n");

/** What the two servers leave in the volume, each as its own uid with the share group added. */
const OWNER_WRITES = [
  "cd /v",
  "mkdir -p world/region secrets bin cache/empty",
  "head -c 3145728 /dev/urandom > world/region/r.0.0.mca",
  "head -c 4096 /dev/urandom > world/level.dat",
  "ln world/level.dat level.bak",
  "ln world/level.dat cache/level.copy",
  "ln -s world/level.dat current",
  "ln -s ../world cache/world",
  "ln -s /usr/lib/jvm/java/bin/java java",
  "ln -s gone/nowhere dangling",
  "truncate -s 16M world/sparse.img",
  "printf data | dd of=world/sparse.img bs=1 seek=8388608 conv=notrunc 2>/dev/null",
  "printf s3cr3t > secrets/token && chmod 600 secrets/token && chmod 750 secrets",
  "printf '#!/bin/sh\\n' > bin/run.sh && chmod 755 bin/run.sh",
  ": > empty.log",
  "printf odd > 'name with spaces & ünïcødé.txt'",
].join("\n");
const OTHER_WRITES = [
  "cd /v",
  "mkdir plugins",
  "printf 'enabled: true\\n' > plugins/other.yml && chmod 640 plugins/other.yml",
  "ln -s other.yml plugins/current.yml",
].join("\n");

/** One line per entry below `/v`: name, type, mode, uid, size, inode, link target, contents. */
const LISTING = [
  "cd /v",
  "find . -mindepth 1 | LC_ALL=C sort | while IFS= read -r path; do",
  '  line=$(stat -c "%F|%a|%u|%s|%i" "$path")',
  '  link=""; sum=""',
  '  if [ -L "$path" ]; then link=$(readlink "$path"); fi',
  '  if [ -f "$path" ] && [ ! -L "$path" ]; then sum=$(sha256sum "$path" | cut -d" " -f1); fi',
  '  printf "%s|%s|%s|%s\\n" "$path" "$line" "$link" "$sum"',
  "done",
].join("\n");

interface Entry {
  readonly type: string;
  readonly mode: number;
  readonly uid: string;
  readonly size: number;
  readonly link: string;
  readonly sha256: string;
  /** The first name, in listing order, of the inode this entry is a name of. */
  readonly inode: string;
}

const parse = (listing: string): Record<string, Entry> => {
  const entries: Record<string, Entry> = {};
  const firstNames = new Map<string, string>();
  for (const line of Arr.filter(Str.split(listing, "\n"), Str.isNonEmpty)) {
    const fields = Str.split(line, "|");
    const field = (index: number) => fields[index] ?? "";
    const path = field(0);
    const type = field(1);
    const inode = field(5);
    if (!firstNames.has(inode)) firstNames.set(inode, path);
    entries[path] = {
      type,
      mode: Number.parseInt(field(2), 8),
      uid: field(3),
      size: type === "directory" ? 0 : Number(field(4)),
      link: field(6),
      sha256: field(7),
      inode: firstNames.get(inode) ?? path,
    };
  }
  return entries;
};

/**
 * What a shared restore promises of an entry: everything but its group, its set-id bits on a
 * file, and group permissions that are the share group's to read and write (a symlink's mode is
 * no permission at all).
 */
const promised = (entry: Entry) => ({
  ...entry,
  mode:
    entry.type === "symbolic link"
      ? 0
      : entry.mode & 0o707 & ~(entry.type === "directory" ? 0 : 0o6000),
});

layer(TestStore.platform, { excludeTestServices: true })(
  "Lab: a whole shared tree restored",
  (it) => {
    it.effect("restores every entry two servers of the share group left, as they left it", () =>
      Lab.live(() =>
        Effect.gen(function* () {
          const tools = yield* Lab.toolsImage;
          const worker = yield* Lab.workerImage;
          const signed = yield* signedIn("tree");
          const volume = yield* volumeIn(signed, signed.project.id, "shared", worker, {
            shareGroupGid: SHARE_GID,
          });
          const readDb = yield* ReadDb;
          const record = yield* readDb.read(VolumeRows.fetchVolume(volume.id));
          const engineVolume = record.allocation?.preparation.engineVolume ?? "";
          const as = (user: string, script: string) =>
            Lab.docker([
              "run",
              "--rm",
              "--network",
              "none",
              "--user",
              user,
              "--group-add",
              String(SHARE_GID),
              "-v",
              `${engineVolume}:/v`,
              tools,
              "sh",
              "-euc",
              script,
            ]);
          yield* as("1000:1000", OWNER_WRITES);
          yield* as("2001:2001", OTHER_WRITES);
          const aclBefore = yield* as("1000:1000", SHARING_ACL);
          const listedBefore = yield* as("0:0", LISTING);
          const before = parse(listedBefore);
          assert.isAbove(Object.keys(before).length, 20);

          const backups = yield* Backups;
          const operationRunner = yield* OperationRunner;
          const backingUp = yield* backups.backup(signed.admin, volume.id);
          const taken = yield* operationRunner.awaitOperation(backingUp);
          assert.strictEqual(taken.state, "done", taken.error ?? "");
          const listed = yield* backups.list(signed.admin, signed.project.id);
          const backup = yield* Effect.fromOption(
            Arr.findFirst(listed.value, (found) => found.kind === "manual"),
          );
          // Wrecked: a world gone, a link broken, a plugin rewritten, something new.
          yield* as("1000:1000", "cd /v && rm -rf world level.bak && printf junk > stray.txt");
          yield* as("2001:2001", "cd /v && printf 'enabled: false\\n' > plugins/other.yml");

          const restoring = yield* backups.restore(signed.admin, backup.id, { keepStopped: true });
          const restored = yield* operationRunner.awaitOperation(restoring);
          assert.strictEqual(restored.state, "done", restored.error ?? "");
          const aclAfter = yield* as("1000:1000", SHARING_ACL);
          assert.strictEqual(aclAfter, aclBefore);
          assert.include(aclAfter, `/v/world/region 2770 1000:${SHARE_GID}`);
          assert.include(aclAfter, `group:${SHARE_GID}:rwx`);
          assert.include(aclAfter, `default:group:${SHARE_GID}:rwx`);
          const listedAfter = yield* as("0:0", LISTING);
          const after = parse(listedAfter);
          assert.deepStrictEqual(Object.keys(after), Object.keys(before));
          for (const [path, entry] of Object.entries(before)) {
            const now = after[path];
            assert.isDefined(now, path);
            if (now === undefined) continue;
            assert.deepStrictEqual(promised(now), promised(entry), path);
            if (now.type === "symbolic link") continue;
            // The share group may read and write every file, and enter and change every directory.
            const group = now.type === "directory" ? 0o070 : 0o060;
            assert.strictEqual(now.mode & group, group, `${path} ${now.mode.toString(8)}`);
          }
          // The other server, its own uid in the group, rewrites the owner's files and adds its own.
          const shared = yield* as(
            "2001:2001",
            "cd /v && printf x >> world/level.dat && mkdir world/region/new && cat secrets/../plugins/other.yml",
          );
          assert.strictEqual(shared, "enabled: true");
          yield* Lab.noLockOrderViolations;
        }),
      ),
    );
  },
);
