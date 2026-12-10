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

import { Backups } from "#lifecycle/Backups.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { signedIn, volumeIn } from "../TestNode.ts";
import * as Lab from "./Lab.ts";
import { LISTING, parse, promised, sharingAcl, shellIn } from "./VolumeTrees.ts";

const SHARE_GID = 2000;
const SHARING_ACL = sharingAcl("world/region");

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
          const as = shellIn(engineVolume, tools, SHARE_GID);
          yield* as("1000:1000", OWNER_WRITES);
          yield* as("2001:2001", OTHER_WRITES);
          const aclBefore = yield* as("1000:1000", SHARING_ACL);
          const listedBefore = yield* as("0:0", LISTING);
          const before = parse(listedBefore);
          assert.isAbove(Object.keys(before).length, 20);

          const backups = yield* Backups;
          const operationRunner = yield* OperationRunner;
          const backingUp = yield* backups.backup(signed.admin, volume.id);
          const taken = yield* operationRunner.awaitOperation(backingUp.operationId);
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
