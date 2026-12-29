/**
 * Alloco dies at any one host call or commit of an upload. The next boot ends what was landing and
 * says so, and the client starts over: nothing is left staged, half written or lost.
 */
import { Ids } from "@alloco/contract";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestCrash from "#ops/TestCrash.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import { versionOf, type WriteBase } from "./files/PathAccess.ts";
import * as TestFiles from "./TestFiles.ts";

const { gives, textAt } = TestFiles;
const encoder = new TextEncoder();
const CHUNK_BYTES = 64;
const HEAD = "7".repeat(CHUNK_BYTES);
const TAIL = "tail!";
const UPLOADED = HEAD + TAIL;
const KEPT = "level-name=world";

/** The disk and engine, which outlive every boot of alloco on them. */
const machine = Layer.mergeAll(
  FakeHost.layer,
  TestOps.scriptedWorkers(() => Effect.succeed(TestFiles.QUIET)),
);

/** One boot of alloco on `directory` and `outside`, its host calls and commits counted by `crash`. */
const boot = (
  directory: string,
  outside: Context.Context<Layer.Success<typeof machine>>,
  crash: TestCrash.Crash,
) => {
  const store = Secrets.layer.pipe(
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(
      Layer.effect(
        CommitCoordinator,
        Effect.map(CommitCoordinator, (commits) => crash.wrap("commit", commits)),
      ),
    ),
    Layer.provideMerge(TestStore.database(directory)),
  );
  const host = crash.wrap("host", Context.get(outside, Host));
  return TestFiles.services(store, { uploadChunkBytes: CHUNK_BYTES }).pipe(
    Layer.provideMerge(Layer.succeedContext(Context.add(outside, Host, host))),
  );
};
type Booted = Layer.Success<ReturnType<typeof boot>>;

/** What alloco was at when it died, and the upload the client knows of. */
interface Client {
  readonly scene: TestFiles.Scene;
  upload: Ids.UploadId | undefined;
}

/** Alloco dies at the `call`th call `first` makes, or never, and `next` runs on the next boot. */
const acrossCrash = Effect.fn("acrossCrash")(
  function* <A, B, E, E2>(
    call: number | undefined,
    first: (client: Client, armed: Effect.Effect<void>) => Effect.Effect<A, E, Booted>,
    next: (client: Client) => Effect.Effect<B, E2, Booted>,
  ) {
    const directory = yield* TestStore.dataDir;
    const outside = yield* Layer.build(machine);
    const crash = TestCrash.make();
    const armed = Effect.sync(() => crash.arm(call));
    const client = yield* Effect.gen(function* () {
      const scene = yield* TestFiles.arranged({ softQuota: true });
      const host = yield* FakeHostControl;
      yield* host.addFile(`${scene.directory}/server.properties`, encoder.encode(KEPT));
      const client: Client = { scene, upload: undefined };
      yield* crash.attempt(first(client, armed));
      return client;
    }).pipe(TestStore.boot(boot(directory, outside, crash)));
    assert.strictEqual(crash.crashed(), call !== undefined);
    yield* next(client).pipe(TestStore.boot(boot(directory, outside, TestCrash.make())));
    return crash.calls();
  },
  // Each node keeps its own time, so nodes run side by side.
  Effect.provide(TestClock.layer()),
  Effect.scoped,
  (node, call) =>
    Effect.catchCause(node, (cause) =>
      Effect.die(`after a crash at call ${call}: ${Cause.pretty(cause)}`),
    ),
);

/** Lets alloco die at each call of a clean run in turn. */
const sweep = Effect.fn("sweep")(function* <A, B, E, E2>(
  first: (client: Client, armed: Effect.Effect<void>) => Effect.Effect<A, E, Booted>,
  next: (client: Client) => Effect.Effect<B, E2, Booted>,
) {
  const total = yield* acrossCrash(undefined, first, next);
  assert.isAbove(total, 5);
  yield* Effect.forEach(Arr.range(1, total), (call) => acrossCrash(call, first, next), {
    concurrency: 8,
    discard: true,
  });
});

const send = Effect.fn("send")(function* (client: Client, target: string, base?: WriteBase) {
  const { admin, unit } = client.scene;
  const files = yield* TestFiles.settling;
  const { id } = yield* files.createUpload(admin, unit, `/data/${target}`, UPLOADED.length, base);
  client.upload = id;
  yield* files.appendChunk(admin, id, 0, encoder.encode(HEAD));
  yield* files.appendChunk(admin, id, HEAD.length, encoder.encode(TAIL));
  return id;
});

/** The landing a crash interrupted, once the next boot ended it. None if it never began. */
const resumedLanding = Effect.gen(function* () {
  const runner = yield* OperationRunner;
  yield* runner.resumeAll;
  const [row] = yield* TestAccess.select`SELECT id FROM operation WHERE kind = 'files.upload'`;
  return row === undefined
    ? undefined
    : yield* runner.awaitOperation(Ids.OperationId.make(String(row[0])));
});

layer(TestStore.platform, { buildPerTest: true })("An upload alloco died in", (it) => {
  it.effect.each(["complete", "abort"] as const)(
    "can be dropped and made again, whatever call of it (%s) was the last",
    (end) => {
      const upload = Effect.fn("upload")(function* (client: Client) {
        const files = yield* TestFiles.settling;
        const id = yield* send(client, "world.zip");
        yield* end === "complete"
          ? files.completeUpload(client.scene.admin, id)
          : files.abortUpload(client.scene.admin, id);
      });
      return sweep(
        (client, armed) => Effect.andThen(armed, upload(client)),
        Effect.fnUntraced(function* (client) {
          const { admin, directory } = client.scene;
          const files = yield* TestFiles.settling;
          yield* resumedLanding;
          if (client.upload !== undefined) {
            yield* Effect.ignore(files.abortUpload(admin, client.upload));
          }
          yield* upload(client);
          yield* gives(textAt(`${directory}/world.zip`), end === "complete" ? UPLOADED : undefined);
          yield* gives(textAt(`${directory}/server.properties`), KEPT);
          yield* gives(TestAccess.select`SELECT id FROM upload`, []);
          // Parts whose upload was never recorded go once they are a day old.
          yield* TestClock.adjust("25 hours");
          yield* files.pruneExpiredUploads;
          const staged = yield* (yield* Host).listDir(`${TestFiles.VOLUMES}/.uploads`, "", {
            limit: 1,
          });
          assert.isEmpty(staged._tag === "listed" ? staged.entries : []);
        }),
      );
    },
  );

  it.effect("still holds its room on the next boot, until it ends", () =>
    acrossCrash(
      undefined,
      Effect.fnUntraced(function* (client) {
        const { admin, directory, unit, volume } = client.scene;
        const files = yield* TestFiles.settling;
        yield* TestFiles.setUsage(directory, { bytesUsed: volume.capBytes - 10, inodesUsed: 5 });
        client.upload = (yield* files.createUpload(admin, unit, "/data/a", 6)).id;
      }),
      Effect.fnUntraced(function* ({ scene: { admin, unit }, upload }) {
        const files = yield* TestFiles.settling;
        const second = files.createUpload(admin, unit, "/data/b", 6);
        yield* TestFiles.refuses(second, { _tag: "FilesOverDiskLimit", held: 6 });
        assert.isDefined(upload);
        yield* files.abortUpload(admin, upload);
        yield* second;
      }),
    ),
  );

  const LANDINGS: ReadonlyArray<{
    readonly name: string;
    readonly target: string;
    readonly base: WriteBase;
  }> = [
    { name: "a new file", target: "world.zip", base: { createOnly: true } },
    {
      name: "a replaced file",
      target: "server.properties",
      base: { ifMatch: versionOf(encoder.encode(KEPT)) },
    },
  ];
  const CASES = LANDINGS.flatMap((landing) => [
    { ...landing, meanwhile: "nothing", saved: undefined },
    { ...landing, meanwhile: "a smaller file", saved: "small" },
    { ...landing, meanwhile: "a file of its size", saved: "1".repeat(UPLOADED.length) },
  ]);
  it.effect.each(CASES)(
    "lands $name and says so, unless $meanwhile was saved there first",
    ({ base, saved, target }) =>
      Effect.gen(function* () {
        let refused = 0;
        yield* sweep(
          Effect.fnUntraced(function* (client, armed) {
            const files = yield* TestFiles.settling;
            const id = yield* send(client, target, base);
            yield* armed;
            yield* files.completeUpload(client.scene.admin, id);
          }),
          Effect.fnUntraced(function* ({ scene }) {
            const path = `${scene.directory}/${target}`;
            const before = yield* textAt(path);
            const isLost = saved !== undefined && before !== UPLOADED;
            if (isLost) {
              yield* (yield* FakeHostControl).addFile(path, encoder.encode(saved));
            }
            const landing = yield* resumedLanding;
            if (landing === undefined) return;
            if (isLost) refused += 1;
            assert.strictEqual(landing.state, isLost ? "failed" : "done", landing.error ?? "");
            yield* gives(textAt(path), isLost ? saved : UPLOADED);
          }),
        );
        if (saved !== undefined) assert.isAbove(refused, 1);
      }),
  );
});
