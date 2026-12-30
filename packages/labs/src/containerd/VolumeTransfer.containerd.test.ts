/**
 * A shared volume on XFS with project quotas, carried out and back in: two servers of its share
 * group (uid 1000, the owner, and uid 2001) leave a tree beside a managed file holding a secret.
 * A backup restores every entry as it was: type, size, contents, link target, which names share an
 * inode, owner and permission bits. The volume's export downloads whole and without the managed file; uploaded back after the
 * volume is wrecked, it restores the tree as the owner's, in the share group and the quota
 * project, and the next start writes the managed file again. A zip that would put a directory
 * where the managed file goes is refused by the check before either server stops. A restore into a
 * directory that left the quota project needs attention until it is back.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import type { Ids } from "@alloco/contract";
import { Backups } from "@alloco/server/backups/Backups.ts";
import * as BackupStepStates from "@alloco/server/backups/BackupStepStates.ts";
import { Variables } from "@alloco/server/catalog/Variables.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { ManagedFiles } from "@alloco/server/storage/ManagedFiles.ts";
import * as VolumeRows from "@alloco/server/storage/VolumeRows.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { EngineWatcher } from "@alloco/server/units/EngineWatcher.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { zipOf } from "@alloco/worker/TestTrees.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import type * as TestNode from "#TestNode.ts";
import { created, recipeOf, signedIn, volumeIn } from "#TestNode.ts";

import * as Lab from "./Lab.ts";
import { LISTING, parse, promised, sharingAcl, shellIn } from "./VolumeTrees.ts";
import { xfsProject, xfsWithProjectQuotas } from "./Xfs.ts";

const SHARE_GID = 2000;
const MiB = 1024 * 1024;
/** What `TestNode.volumeIn` gives a volume. */
const CAP_BYTES = 64 * MiB;
/** The managed file, relative to the volume's root, and where the owner's server sees it. */
const MANAGED = "server.properties";
const SECRET = "hunter2";
const SHARING_ACL = sharingAcl("world");

/** A server that idles in the share group until it is stopped. */
const idleRecipe = (tools: string, slug: string, uid: number, cmd: string) => `
slug: ${slug}
name: ${slug}
runtime:
  image: ${tools}
  user: { uid: ${uid}, gid: ${uid} }
  cmd: ${cmd}
  workingDir: /data
  stopGraceSeconds: 1
volumes:
  - name: world
    target: /data
    shareGroup: { name: world, gid: ${SHARE_GID} }
install: []
`;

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

/** Every member name of a tar, without a leading `./` or a trailing `/`. */
const membersOf = Effect.fn("membersOf")(function* (tar: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* Lab.scratch("export-");
  yield* fs.writeFile(`${directory}/export.tar`, tar);
  const listed = yield* Lab.host("tar", ["-tf", `${directory}/export.tar`]);
  return Arr.map(Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty), (name) =>
    name.replace(/^\.\//u, "").replace(/\/$/u, ""),
  );
});

/** The unit's server container and how many runs it has had: both change when it stops. */
const containerOf = Effect.fn("containerOf")(function* (
  node: Pick<TestNode.Node, "send" | "cookie">,
  unitId: Ids.UnitId,
) {
  const id = yield* Lab.serverOf(unitId);
  const runs = yield* Lab.runsOf(node, unitId);
  return { id, runs: runs.length };
});

layer(Lab.platform, { excludeTestServices: true })(
  "Lab: a shared quota volume exported and imported",
  (it) => {
    it.effect(
      "exports without its managed file, imports as its owner's, and checks a bad archive first",
      (ctx) =>
        Effect.gen(function* () {
          const root = yield* xfsWithProjectQuotas(ctx);
          const store = yield* TestStore.dataDir;
          yield* Lab.live(
            () =>
              Effect.gen(function* () {
                const tools = yield* Lab.toolsImage;
                const worker = yield* Lab.workerImage;
                const signed = yield* signedIn("transfer");
                const volume = yield* volumeIn(signed, signed.project.id, "world", worker, {
                  shareGroupGid: SHARE_GID,
                });
                const readDb = yield* ReadDb;
                const record = yield* readDb.read(VolumeRows.fetchVolume(volume.id));
                const allocation = record.allocation;
                if (allocation === null) return yield* Effect.die("the volume holds no allocation");
                assert.strictEqual(allocation.preparation.quota, "hard");
                const quotaProject = allocation.quotaProjectId;
                if (quotaProject === null) return yield* Effect.die("the volume has no quota");
                const as = shellIn(allocation.directory, SHARE_GID);

                const cmd = yield* Lab.encodeJson([
                  "sh",
                  "-c",
                  "trap 'exit 0' TERM; while :; do sleep 1; done",
                ]);
                const runtime = yield* Lab.served(tools, "alloco-lab/tools");
                const unitOf = Effect.fn("unitOf")(function* (slug: string, uid: number) {
                  const revision = yield* recipeOf(signed, {
                    slug,
                    name: slug,
                    yaml: idleRecipe(runtime, slug, uid, cmd),
                  });
                  const unit = yield* created(signed, {
                    name: slug,
                    kind: "game",
                    recipeRevisionId: revision,
                    mounts: [{ volumeId: volume.id, target: "/data" }],
                    start: false,
                  });
                  return unit.id;
                });
                const owner = yield* unitOf("owner", 1000);
                const other = yield* unitOf("other", 2001);
                const variables = yield* Variables;
                yield* variables.edit(signed.admin, { kind: "unit", id: owner }, [
                  { op: "set", key: "RCON_PASSWORD", kind: "secret", value: SECRET },
                ]);
                const managed = yield* ManagedFiles;
                yield* managed.create(signed.admin, owner, {
                  target: `/data/${MANAGED}`,
                  content: "rcon.password={{RCON_PASSWORD}}\n",
                });
                for (const unit of [owner, other]) {
                  yield* TestLifecycle.startNow(unit);
                }
                const managedNow = as("0:0", `stat -c '%a %u' /v/${MANAGED}`);
                const managedStarted = yield* managedNow;
                assert.strictEqual(managedStarted, "440 1000");
                yield* as("1000:1000", OWNER_WRITES);
                yield* as("2001:2001", OTHER_WRITES);
                const aclBefore = yield* as("1000:1000", SHARING_ACL);
                const listedBefore = yield* as("0:0", LISTING);
                const before = parse(listedBefore);
                assert.isAbove(Object.keys(before).length, 15);
                assert.strictEqual(before[`./plugins/other.yml`]?.uid, "2001");

                const backups = yield* Backups;
                const operationRunner = yield* OperationRunner;
                /** Restores `backupId`, then finds every entry as before, but for owners `uidOf` tells. */
                const restores = Effect.fn("restores")(function* (
                  backupId: Ids.BackupId,
                  uidOf: (uid: string) => string,
                ) {
                  const restoring = yield* backups.restore(signed.admin, backupId, {
                    keepStopped: false,
                  });
                  const restored = yield* operationRunner.awaitOperation(restoring);
                  assert.strictEqual(restored.state, "done", restored.error ?? "");
                  const listed = yield* as("0:0", LISTING);
                  const after = parse(listed);
                  assert.deepStrictEqual(
                    Record.map(after, promised),
                    Record.map(before, (entry) => promised({ ...entry, uid: uidOf(entry.uid) })),
                  );
                  for (const [path, { type, mode }] of Object.entries(after)) {
                    if (type === "symbolic link" || path === `./${MANAGED}`) continue;
                    // The share group may read and write every file, and enter and change every directory.
                    const group = type === "directory" ? 0o070 : 0o060;
                    assert.strictEqual(mode & group, group, `${path} ${mode.toString(8)}`);
                  }
                  const aclAfter = yield* as("1000:1000", SHARING_ACL);
                  assert.strictEqual(aclAfter, aclBefore);
                  assert.include(aclAfter, `group:${SHARE_GID}:rwx`);
                  assert.include(aclAfter, `default:group:${SHARE_GID}:rwx`);
                  return listed;
                });
                const wreck = Effect.andThen(
                  as(
                    "1000:1000",
                    `cd /v && rm -rf world level.bak ${MANAGED} && printf junk > stray.txt`,
                  ),
                  as("2001:2001", "cd /v && printf 'enabled: false\\n' > plugins/other.yml"),
                );

                // 0. A backup keeps each entry's own owner.
                const backingUp = yield* backups.backup(signed.admin, volume.id);
                const taken = yield* operationRunner.awaitOperation(backingUp.operationId);
                assert.strictEqual(taken.state, "done", taken.error ?? "");
                yield* wreck;
                yield* restores(backingUp.backupId, (uid) => uid);

                // 1. The export downloads whole, its digest the one recorded, and leaves the managed file out.
                const exporting = yield* backups.backup(signed.admin, volume.id, "export");
                const exported = yield* operationRunner.awaitOperation(exporting.operationId);
                assert.strictEqual(exported.state, "done", exported.error ?? "");
                const exportRow = (yield* backups.get(signed.admin, exporting.backupId)).value;
                assert.strictEqual(exportRow.kind, "export");
                assert.strictEqual(exportRow.destination.kind, "local");
                assert.isNotNull(exportRow.expiresAt);
                assert.isFalse(exportRow.includesManagedFiles);
                const archive = yield* backups.download(signed.admin, exportRow.id);
                assert.strictEqual(archive.format, "tar.zst");
                const chunks = yield* Stream.runCollect(archive.bytes);
                const bytes = Buffer.concat(chunks);
                const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
                assert.strictEqual(archive.sha256, digest);
                assert.strictEqual(exportRow.sha256, digest);
                const tar = NodeZlib.zstdDecompressSync(bytes);
                const members = yield* membersOf(tar);
                assert.include(members, "world/level.dat");
                assert.include(members, "plugins/other.yml");
                assert.notInclude(members, MANAGED);
                assert.notInclude(tar.toString("latin1"), SECRET);

                // 2. Wrecked, then sent back: an upload, stored whole.
                yield* wreck;
                const uploaded = yield* backups.upload(signed.admin, volume.id, {
                  declaredBytes: bytes.length,
                  body: Stream.make(new Uint8Array(bytes)),
                });
                assert.strictEqual(uploaded.kind, "uploaded");
                assert.strictEqual(uploaded.state, "done");
                assert.strictEqual(uploaded.format, "tar.zst");

                // 3. Restored: the tree is back as the owner's, shared and in the quota project.
                const listedAfter = yield* restores(uploaded.id, () => "1000");
                const kernel = yield* xfsProject(root, quotaProject);
                assert.strictEqual(kernel.hardBytes, CAP_BYTES);
                assert.isAtLeast(kernel.usedBytes, 3 * MiB, "the restored tree is in the project");
                const managedRestarted = yield* managedNow;
                assert.strictEqual(managedRestarted, "440 1000");
                const secret = yield* as("1000:1000", `cat /v/${MANAGED}`);
                assert.strictEqual(secret, `rcon.password=${SECRET}`);
                yield* backups.settle;
                const settled = yield* backups.list(signed.admin, signed.project.id);
                assert.isFalse(Arr.some(settled.value, (row) => row.id === uploaded.id));

                // 4. A zip that would make the managed file a directory: refused before anything stops.
                const servers = Effect.forEach(
                  [owner, other],
                  (unit) => containerOf(signed, unit),
                  {
                    concurrency: 1,
                  },
                );
                const running = yield* servers;
                const zip = yield* Effect.promise(() =>
                  zipOf({ name: `${MANAGED}/inner`, content: "x" }),
                );
                const refusedUpload = yield* backups.upload(signed.admin, volume.id, {
                  declaredBytes: zip.length,
                  body: Stream.make(new Uint8Array(zip)),
                });
                assert.strictEqual(refusedUpload.format, "zip");
                const refusing = yield* backups.restore(signed.admin, refusedUpload.id, {
                  keepStopped: false,
                });
                const refused = yield* operationRunner.awaitOperation(refusing);
                assert.strictEqual(refused.state, "failed");
                const failedAt = Arr.findFirst(
                  refused.steps,
                  (step) => step.state === "failed",
                ).pipe(
                  Option.map((step) => step.tag),
                  Option.getOrNull,
                );
                assert.strictEqual(failedAt, BackupStepStates.STEPS.check);
                const stillRunning = yield* servers;
                assert.deepStrictEqual(stillRunning, running, "neither server stopped");
                const listedRefused = yield* as("0:0", LISTING);
                assert.strictEqual(listedRefused, listedAfter);

                // 5. Its directory left the quota project: the restore does not end as done.
                // Mounting the volume made its limit due again, and a pass puts the directory back with
                // it. The node's own pass can come during the restore, so that one is made again.
                const { escaping, escaped } = yield* Effect.gen(function* () {
                  yield* (yield* EngineWatcher).reconcile;
                  yield* Lab.host("chattr", ["-P", "-p", "0", allocation.directory]);
                  const escaping = yield* backups.restore(signed.admin, backingUp.backupId, {
                    keepStopped: false,
                  });
                  return { escaping, escaped: yield* operationRunner.awaitOperation(escaping) };
                }).pipe(
                  Effect.repeat({ until: ({ escaped }) => escaped.state !== "done", times: 2 }),
                );
                assert.strictEqual(escaped.state, "needs_attention", escaped.error ?? "");
                assert.include(escaped.error, "not held to its cap: it is in quota project 0");
                yield* Lab.host("chattr", ["+P", "-p", String(quotaProject), allocation.directory]);
                yield* operationRunner.recover(signed.admin, escaping, "retry");
                const retried = yield* operationRunner.awaitOperation(escaping);
                assert.strictEqual(retried.state, "done", retried.error ?? "");
                yield* Lab.noLockOrderViolations;
              }),
            { root, store },
          );
        }),
    );
  },
);
