/**
 * The end of an update on a disk that fails as the record is renamed: ext4 over `dm-flakey`. It
 * shows on the kernel itself what the updater's model only assumes, that `done` can be read there
 * though a power cut takes it back. Needs root, and skips without `dm-flakey`.
 */
import * as NodeChildProcess from "node:child_process";

import { Host } from "@alloco/runtime/host/Host.ts";
import * as TestUpdater from "@alloco/server/system/TestUpdater.ts";
import * as UpdateRecord from "@alloco/server/system/UpdateRecord.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

const run = (command: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(command, args, { encoding: "utf8" }).trim();
const NAME = `alloco-flakey-${process.pid}`;
const MIB = 1024 * 1024;

const flakey = Effect.fn("flakey")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const image = `${dir}/disk.img`;
  const at = `${dir}/disk`;
  yield* fs.makeDirectory(at);
  yield* fs.writeFile(image, new Uint8Array());
  yield* fs.truncate(image, 128 * MIB);
  const loop = yield* Effect.acquireRelease(
    Effect.sync(() => run("losetup", "--find", "--show", image)),
    (device) => Effect.sync(() => run("losetup", "--detach", device)),
  );
  const table = (feature: string) =>
    `0 ${(128 * MIB) / 512} flakey ${loop} 0 ${feature === "" ? "1 0" : `0 1 1 ${feature}`}`;
  yield* Effect.acquireRelease(
    Effect.sync(() => run("dmsetup", "create", NAME, "--table", table(""))),
    () => Effect.sync(() => run("dmsetup", "remove", "--retry", NAME)),
  );
  const load = (feature: string) => {
    // Neither may flush: what is not on disk yet must stay so.
    run("dmsetup", "suspend", "--noflush", "--nolockfs", NAME);
    try {
      run("dmsetup", "load", NAME, "--table", table(feature));
    } finally {
      // Whoever touches a suspended device hangs, this process and its cleanup too.
      run("dmsetup", "resume", NAME);
    }
  };
  run("mkfs.ext4", "-q", `/dev/mapper/${NAME}`);
  const mount = () => run("mount", `/dev/mapper/${NAME}`, at);
  const unmount = () => {
    if (NodeChildProcess.spawnSync("mountpoint", ["--quiet", at]).status !== 0) return;
    if (NodeChildProcess.spawnSync("umount", [at]).status !== 0) run("umount", "--lazy", at);
  };
  yield* Effect.acquireRelease(Effect.sync(mount), () => Effect.sync(unmount));
  return {
    at,
    breaks: () => load("error_writes"),
    /** The power goes while the disk is broken, and comes back with it whole. */
    powerCut: Effect.sync(() => {
      run("umount", at);
      load("");
      mount();
    }),
  };
});

// As it says how the update ended, the file is synced first, and the directory after the rename.
// The first sync also takes with it that the copy of the database was removed just before: a power
// cut then brings the copy back, and the update goes back with it.
it.effect.each([
  { broken: "file", at: 1, next: "back", ends: "rolled_back", left: TestUpdater.restored },
  { broken: "directory", at: 2, next: "on", ends: "done", left: TestUpdater.swapped },
] as const)(
  "takes no change when the disk breaks at the sync of the $broken, and a resume after the power cut ends it",
  ({ at: nth, next, ends, left }, ctx) =>
    Effect.gen(function* () {
      const isMissing = yield* Effect.isFailure(
        Effect.try({
          try: () => [run("modprobe", "dm-flakey"), run("dmsetup", "version")],
          catch: String,
        }),
      );
      if (isMissing) return yield* Effect.sync(() => ctx.skip("needs dm-flakey and dmsetup"));
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-disk-" });
      const { at, breaks, powerCut } = yield* flakey(dir);
      let syncs = 0;
      const beforeSync = () => {
        syncs -= 1;
        if (syncs === 0) breaks();
      };
      yield* Effect.gen(function* () {
        const node = yield* TestUpdater.UpdateWorld;
        const host = yield* Host;
        const breaking = Host.of({
          ...host,
          writeFileAt: (root, relPath, content, options) => {
            if (new TextDecoder().decode(content).includes('"stage":"done"')) syncs = nth;
            return host.writeFileAt(root, relPath, content, options);
          },
        });
        // The world was made without an fsync, unlike a node.
        run("sync", "--file-system", at);
        const exit = yield* TestUpdater.runOnce().pipe(Effect.provideService(Host, breaking));
        // What `alloco` adds the advice for the disk to.
        assert.match(String(exit), /EIO|EROFS/u);
        yield* TestUpdater.recordedAt("done");
        const isHeld = yield* UpdateRecord.unsettled(node.dataDir);
        assert.isTrue(isHeld, "the node refuses changes");

        yield* powerCut;
        const lost = yield* UpdateRecord.read(node.dataDir);
        assert.strictEqual(Option.getOrUndefined(lost)?.next, next);
        yield* TestUpdater.finishes(TestUpdater.resumeOnce(), ends);
        yield* left;
        const isStillHeld = yield* UpdateRecord.unsettled(node.dataDir);
        assert.isFalse(isStillHeld);
      }).pipe(Effect.provide(TestUpdater.layerFrom(undefined, { at, beforeSync })));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  { tags: ["root"] },
);
