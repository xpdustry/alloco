/**
 * The key file's edges the key ring's own tests leave open: the order of a new key's fsyncs, a
 * staged key that is a FIFO, and a secret whose value is empty.
 */
import * as NodeChildProcess from "node:child_process";

import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { CommitCoordinator } from "./Commit.ts";
import { Secrets } from "./Secrets.ts";
import * as TestStore from "./TestStore.ts";

/** The real file system, recording each fsync by path and each hard link, in order. */
const recordingFs = (log: Array<string>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      FileSystem.FileSystem.of({
        ...fs,
        open: (path, options) =>
          Effect.map(
            fs.open(path, options),
            (handle) =>
              new Proxy(handle, {
                get: (target, property, receiver) =>
                  property === "sync"
                    ? Effect.andThen(
                        Effect.sync(() => log.push(`sync ${path}`)),
                        target.sync,
                      )
                    : Reflect.get(target, property, receiver),
              }),
          ),
        link: (from, to) =>
          Effect.andThen(
            Effect.sync(() => log.push(`link ${to}`)),
            fs.link(from, to),
          ),
      }),
    ),
  ).pipe(Layer.provide(TestStore.platform));

const createSecret = Effect.fn("createSecret")(function* (value: string) {
  const commits = yield* CommitCoordinator;
  const secrets = yield* Secrets;
  return yield* commits.commit(
    Effect.map(
      secrets.createVersion({ scope: "node", keyName: "EMPTY", plaintext: Redacted.make(value) }),
      (result) => ({ result }),
    ),
  );
});

layer(TestStore.platform, { buildPerTest: true })("store/KeyFile", (it) => {
  it.effect("syncs a new key's directory before the database records it, and after linking", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const log: Array<string> = [];
      yield* TestStore.boot(TestStore.layer(directory).pipe(Layer.provide(recordingFs(log))))(
        Effect.void,
      );
      const key = TestStore.keyFile(directory);
      const linked = log.indexOf(`link ${key}`);
      assert.isAtLeast(linked, 0, log.join("\n"));
      const staged = log.findIndex((entry) => entry.startsWith(`sync ${key}.`));
      const directorySyncs = log.flatMap((entry, index) =>
        entry === `sync ${directory}` ? [index] : [],
      );
      // The staged key, then its directory entry, are durable before anything records the key.
      assert.isTrue(
        directorySyncs.some((index) => index > staged && index < linked),
        log.join("\n"),
      );
      assert.isTrue(
        directorySyncs.some((index) => index > linked),
        log.join("\n"),
      );
    }),
  );

  it.effect("refuses a staged key that is a FIFO without waiting on it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);
      yield* fs.remove(TestStore.keyFile(directory));
      const fifo = `${TestStore.keyFile(directory)}.0123456789ab.tmp`;
      const made = NodeChildProcess.spawnSync("mkfifo", ["-m", "0600", fifo]);
      assert.strictEqual(made.status, 0, made.stderr.toString());
      const refused = yield* Effect.void.pipe(
        TestStore.boot(TestStore.layer(directory)),
        Effect.flip,
      );
      assert.include(refused.message, "not a regular file");
    }),
  );

  it.effect("round-trips an empty secret across a restart", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const id = yield* TestStore.boot(TestStore.layer(directory))(createSecret(""));
      const opened = yield* TestStore.boot(TestStore.layer(directory))(
        Effect.flatMap(Secrets, (secrets) => secrets.decryptVersion(id)),
      );
      assert.strictEqual(Redacted.value(opened), "");
    }),
  );
});
