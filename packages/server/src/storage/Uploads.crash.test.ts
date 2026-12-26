/**
 * Resumable uploads converge after alloco dies at any one host call or commit: the client then
 * aborts the upload it started, if it learned of one, and makes its whole sequence again against
 * a fresh boot on the same store and disk, and nothing is left staged, reserved or half-written.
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestCrash from "#ops/TestCrash.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import { versionOf } from "./files/PathAccess.ts";
import * as TestFiles from "./TestFiles.ts";

const { MiB, VOLUMES } = TestFiles;
const STAGING = `${VOLUMES}/.uploads`;
const CAP = 64 * MiB;
const PATH = "/data/world.zip";
// A small part size exercises the exact same multi-chunk crash paths without hashing/copying 8 MiB per crash point.
const CHUNK_BYTES = 64;
const FIRST = new Uint8Array(CHUNK_BYTES).fill(7);
const SECOND = new TextEncoder().encode("tail!");
const TOTAL = FIRST.length + SECOND.length;
const UPLOADED = Buffer.concat([FIRST, SECOND]);
const KEPT = new TextEncoder().encode("level-name=world");
const FILL = new Uint8Array(16);

/** The disk and engine, which outlive every boot of alloco on them. */
const machine = Layer.mergeAll(
  FakeHost.layer,
  TestOps.scriptedWorkers(() => Effect.succeed({ exitCode: 0, logs: "" })),
);

type Machine = Layer.Success<typeof machine>;

/** One boot of alloco on `directory` and `outside`, its host calls and commits counted by `crash`. */
const boot = (directory: string, outside: Context.Context<Machine>, crash: TestCrash.Crash) =>
  TestFiles.services(
    Secrets.layer.pipe(
      Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
      Layer.provideMerge(
        Layer.effect(
          CommitCoordinator,
          Effect.map(CommitCoordinator, (commits) => crash.wrap("commit", commits)),
        ),
      ),
      Layer.provideMerge(TestStore.database(directory)),
    ),
    { uploadChunkBytes: CHUNK_BYTES },
  ).pipe(
    Layer.provideMerge(
      Layer.succeedContext(
        Context.add(outside, Host, crash.wrap("host", Context.get(outside, Host))),
      ),
    ),
  );

interface Scene {
  readonly admin: Principal;
  readonly unit: Ids.UnitId;
  readonly volume: Ids.VolumeId;
  readonly directory: string;
}

/** A server mounting a prepared 64 MiB volume at `/data` on a node without quotas. */
const arrange = Effect.map(
  TestFiles.arranged({ softQuota: true }),
  ({ admin, unit, volume, directory }): Scene => ({ admin, unit, volume: volume.id, directory }),
);

/** The volume has exactly `bytes` free, as a walk of it finds. */
const headroom = Effect.fn("headroom")(function* (directory: string, bytes: number) {
  const host = yield* FakeHostControl;
  yield* host.setUsage(directory, { bytesUsed: CAP - bytes, inodesUsed: 5 });
  yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
});

/** The upload the client's last go started, once the node answered with it. */
interface Started {
  upload: Ids.UploadId | undefined;
}

/** What the client does, all of it again after any failure. */
const flows = {
  complete: Effect.fn("flows.complete")(function* (scene: Scene, started: Started) {
    const files = yield* TestFiles.settling;
    const upload = yield* files.createUpload(scene.admin, scene.unit, PATH, TOTAL);
    started.upload = upload.id;
    yield* files.appendChunk(scene.admin, upload.id, 0, FIRST);
    yield* files.appendChunk(scene.admin, upload.id, FIRST.length, SECOND);
    yield* files.completeUpload(scene.admin, upload.id);
  }),
  abort: Effect.fn("flows.abort")(function* (scene: Scene, started: Started) {
    const files = yield* TestFiles.settling;
    const upload = yield* files.createUpload(scene.admin, scene.unit, PATH, TOTAL);
    started.upload = upload.id;
    yield* files.appendChunk(scene.admin, upload.id, 0, FIRST);
    yield* files.abortUpload(scene.admin, upload.id);
  }),
} as const;

type Flow = keyof typeof flows;

const contentOf = Effect.fn("contentOf")(function* (path: string) {
  const host = yield* FakeHostControl;
  const found = yield* host.entry(path);
  return found?.type === "file" ? Option.some(found.content) : Option.none();
});

const stagingDirs = Effect.gen(function* () {
  const host = yield* Host;
  const listed = yield* host.listDir(STAGING, "", { limit: 100 });
  return listed._tag === "listed" ? Arr.map(listed.entries, (entry) => entry.name) : [];
});

/** Bytes the volume's live, unfinished uploads still hold back from every save. */
const reserved = (volume: Ids.VolumeId) =>
  Effect.map(
    TestAccess.select`
        SELECT COALESCE(SUM(total_bytes), 0) FROM upload
        WHERE volume_id = ${volume} AND completed_at IS NULL
      `,
    (rows) => Number(rows[0]?.[0]),
  );

/**
 * The node resumes what the crash interrupted, as it does on boot; then the client's retry aborts
 * the upload it started, whatever became of it, and starts over. Refused because the node still
 * lands that upload, the client waits for the landing to end first.
 */
const retried = Effect.fn("retried")(function* (flow: Flow, scene: Scene, started: Started) {
  const files = yield* TestFiles.settling;
  const operationRunner = yield* OperationRunner;
  yield* operationRunner.resumeAll;
  const upload = started.upload;
  if (upload !== undefined) {
    const abort = Effect.ignore(files.abortUpload(scene.admin, upload));
    yield* files.abortUpload(scene.admin, upload).pipe(
      Effect.catchTags({
        OperationBusy: (busy) =>
          Effect.andThen(
            Effect.forEach(busy.operations ?? [], operationRunner.awaitOperation, {
              concurrency: 1,
              discard: true,
            }),
            abort,
          ),
      }),
      Effect.ignore,
    );
  }
  yield* flows[flow](scene, { upload: undefined });
});

/** Where every crash point must leave the node once the client retried its sequence. */
const converged = Effect.fn("converged")(function* (flow: Flow, scene: Scene) {
  const landed = yield* contentOf(`${scene.directory}/world.zip`);
  if (flow === "complete") {
    assert.isTrue(Buffer.from(Option.getOrThrow(landed)).equals(UPLOADED));
  } else {
    assert.isTrue(Option.isNone(landed));
  }
  const kept = yield* contentOf(`${scene.directory}/server.properties`);
  assert.deepStrictEqual(Option.getOrUndefined(kept), KEPT);
  const rows = yield* TestAccess.select`SELECT id FROM upload`;
  assert.deepStrictEqual(rows, []);
  const held = yield* reserved(scene.volume);
  assert.strictEqual(held, 0);
  // Nothing holds room back: a save filling the volume exactly fits.
  yield* headroom(scene.directory, FILL.length);
  const files = yield* TestFiles.settling;
  yield* files.writeFile(scene.admin, scene.unit, "/data/fill.bin", FILL);
  // A staging directory whose upload never got recorded goes once it is a day old.
  yield* TestClock.adjust("25 hours");
  yield* files.pruneExpiredUploads;
  const left = yield* stagingDirs;
  assert.deepStrictEqual(left, []);
});

type Booted = Layer.Success<ReturnType<typeof boot>>;

/** Runs `body` on one boot of the node, its calls counted by `crash`. */
type Run = <B, E>(
  crash: TestCrash.Crash,
  body: Effect.Effect<B, E, Booted>,
) => Effect.Effect<B, never, Platform>;

type Platform = Layer.Success<typeof TestStore.platform>;

/** A node arranged once: its store, copied into every node of a sweep, and its volume's root. */
interface Template {
  readonly from: string;
  readonly scene: Scene;
  readonly root: Owner;
}

type Owner = Parameters<typeof Host.Service.ensureVolumeDir>[1];

const STORE_FILES = ["alloco.db", "master.key"];

/** The disk of an arranged node, which its copied store expects. */
const seed = Effect.fn("seed")(function* ({ scene, root }: Template) {
  const control = yield* FakeHostControl;
  yield* control.setQuotaUnavailable("no project quotas");
  const host = yield* Host;
  yield* host.ensureVolumeDir(scene.directory, root);
  yield* control.addFile(`${scene.directory}/server.properties`, KEPT);
});

const template = Effect.gen(function* () {
  const from = yield* TestStore.dataDir;
  const outside = yield* Layer.build(machine);
  const scene = yield* TestStore.boot(boot(from, outside, TestCrash.make()))(arrange);
  const control = Context.get(outside, FakeHostControl);
  const found = yield* control.entry(scene.directory);
  if (found?.type !== "directory") return yield* Effect.die("the volume was never prepared");
  const template: Template = {
    from,
    scene,
    root: { uid: found.uid, gid: found.gid, mode: found.mode },
  };
  return template;
});

/** A node like `template`'s, on its own store, disk and engine, booted as `runs` asks. */
const onNode = Effect.fn("onNode")(function* <A, E>(
  from: Template,
  runs: (scene: Scene, run: Run) => Effect.Effect<A, E, Platform>,
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* TestStore.dataDir;
  yield* Effect.forEach(
    STORE_FILES,
    (file) => fs.copyFile(`${from.from}/${file}`, `${directory}/${file}`),
    { concurrency: 1, discard: true },
  );
  const outside = yield* Layer.build(machine);
  yield* Effect.provideContext(seed(from), outside);
  const run: Run = (crash, body) =>
    TestStore.boot(boot(directory, outside, crash))(body).pipe(Effect.orDie);
  return yield* runs(from.scene, run);
});

/** Each node keeps its own time, so nodes run side by side without moving each other's clocks. */
const world = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.provide(body, TestClock.layer()));

/** The client's first go at `flow`, alloco counting its calls to die at `dieAt`, or never. */
const attempt = (
  flow: Flow,
  scene: Scene,
  crash: TestCrash.Crash,
  dieAt: number | undefined,
  started: Started = { upload: undefined },
) =>
  Effect.andThen(
    headroom(scene.directory, TOTAL),
    Effect.andThen(
      Effect.sync(() => crash.arm(dieAt)),
      flows[flow](scene, started),
    ),
  );

/**
 * Counts the calls a clean run of `flow` makes, then, on a fresh node for each, lets alloco die
 * at that one call and the client retry the whole flow against the next boot.
 */
const sweep = Effect.fn("sweep")(function* (flow: Flow) {
  const from = yield* template;
  const total = yield* world(
    onNode(from, (scene, run) =>
      Effect.gen(function* () {
        const crash = TestCrash.make();
        yield* run(crash, attempt(flow, scene, crash, undefined));
        yield* run(TestCrash.make(), converged(flow, scene));
        return crash.calls();
      }),
    ),
  );
  yield* Effect.forEach(
    Arr.range(1, total),
    (call) =>
      world(
        onNode(from, (scene, run) =>
          Effect.gen(function* () {
            const crash = TestCrash.make();
            const started: Started = { upload: undefined };
            yield* run(crash, crash.attempt(attempt(flow, scene, crash, call, started)));
            assert.isTrue(crash.crashed(), `call ${call} never came`);
            yield* run(
              TestCrash.make(),
              Effect.andThen(retried(flow, scene, started), converged(flow, scene)),
            );
          }),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.die(`${flow}: after a crash at call ${call} of ${total}: ${Cause.pretty(cause)}`),
        ),
      ),
    { concurrency: 8, discard: true },
  );
  return total;
});

layer(TestStore.platform, { buildPerTest: true })("Uploads crash sweep", (it) => {
  it.effect.each(["complete", "abort"] as const)(
    "converges after a crash at any one call of a %s flow",
    (flow) =>
      Effect.gen(function* () {
        const total = yield* sweep(flow);
        assert.isAbove(total, 10);
      }),
  );

  const TARGETS = [
    { name: "a new file", target: "world.zip", ifMatch: null },
    { name: "a replaced file", target: "server.properties", ifMatch: versionOf(KEPT) },
  ];

  /**
   * Uploads `target`, alloco dying at each call from its completion on. `between` runs before the
   * next boot, and `check` once that boot ended the landing, if the crash left one.
   */
  const sweepLanding = Effect.fn("sweepLanding")(function* (
    { target, ifMatch }: (typeof TARGETS)[number],
    between: (path: string) => Effect.Effect<void, never, FakeHostControl>,
    check: (state: string, content: Uint8Array, label: string) => void,
  ) {
    const from = yield* template;
    const base = ifMatch === null ? { createOnly: true as const } : { ifMatch };
    const uploaded = Effect.fn("uploaded")(function* (scene: Scene, arm: () => void) {
      const { admin, unit, directory } = scene;
      const files = yield* TestFiles.settling;
      yield* headroom(directory, TOTAL);
      const { id } = yield* files.createUpload(admin, unit, `/data/${target}`, TOTAL, base);
      yield* files.appendChunk(admin, id, 0, FIRST);
      yield* files.appendChunk(admin, id, FIRST.length, SECOND);
      arm();
      yield* files.completeUpload(admin, id);
    });
    const resumed = Effect.fn("resumed")(function* (path: string, call: number | undefined) {
      yield* between(path);
      const runner = yield* OperationRunner;
      yield* runner.resumeAll;
      const rows = yield* TestAccess.select`SELECT id FROM operation WHERE kind = 'files.upload'`;
      for (const [id] of rows) {
        const ended = yield* runner.awaitOperation(Ids.OperationId.make(String(id)));
        const landed = yield* contentOf(path);
        check(ended.state, Option.getOrThrow(landed), `call ${call}: ${ended.error}`);
      }
    });
    const dying = (call: number | undefined) =>
      world(
        onNode(from, (scene, run) =>
          Effect.gen(function* () {
            const crash = TestCrash.make();
            const upload = uploaded(scene, () => crash.arm(call));
            yield* run(crash, crash.attempt(upload));
            yield* run(TestCrash.make(), resumed(`${scene.directory}/${target}`, call));
            return crash.calls();
          }),
        ),
      );
    const total = yield* dying(undefined);
    assert.isAbove(total, 5);
    yield* Effect.forEach(Arr.range(1, total), dying, { concurrency: 8, discard: true });
  });

  it.effect.each(TARGETS)("lands $name that a crash interrupted, and says so", (of) =>
    sweepLanding(
      of,
      () => Effect.void,
      (state, content, label) => {
        assert.strictEqual(state, "done", label);
        assert.isTrue(Buffer.from(content).equals(UPLOADED), label);
      },
    ),
  );

  it.effect.each(
    TARGETS.flatMap((of) => [
      { ...of, other: "a smaller file", saved: FILL },
      { ...of, other: "a file of the same size", saved: new Uint8Array(TOTAL).fill(1) },
    ]),
  )("says $name did not land when a crash left $other there", ({ saved, ...of }) =>
    Effect.gen(function* () {
      let refused = 0;
      yield* sweepLanding(
        of,
        (path) =>
          Effect.gen(function* () {
            const host = yield* FakeHostControl;
            const found = yield* host.entry(path);
            const hasLanded = found?.type === "file" && Buffer.from(found.content).equals(UPLOADED);
            if (!hasLanded) yield* host.addFile(path, saved);
          }),
        (state, content, label) => {
          const hasLanded = Buffer.from(content).equals(UPLOADED);
          if (!hasLanded) refused += 1;
          assert.strictEqual(state, hasLanded ? "done" : "failed", label);
          if (!hasLanded) assert.deepStrictEqual(content, saved, label);
        },
      );
      assert.isAbove(refused, 1);
    }),
  );

  it.effect("refuses to land over a file of the same size that was there first", () =>
    Effect.gen(function* () {
      const from = yield* template;
      yield* onNode(from, (scene, run) =>
        run(
          TestCrash.make(),
          Effect.gen(function* () {
            const { admin, unit, directory } = scene;
            const files = yield* TestFiles.settling;
            const host = yield* FakeHostControl;
            const { id } = yield* files.createUpload(admin, unit, PATH, FIRST.length, {
              createOnly: true,
            });
            yield* files.appendChunk(admin, id, 0, FIRST);
            const other = new Uint8Array(FIRST.length).fill(1);
            yield* host.addFile(`${directory}/world.zip`, other);
            const refused = yield* Effect.flip(files.completeUpload(admin, id));
            assert.strictEqual(TestFiles.endedWith(refused), "already_exists");
            const kept = yield* contentOf(`${directory}/world.zip`);
            assert.deepStrictEqual(Option.getOrUndefined(kept), other);
          }),
        ),
      );
    }),
  );
});
