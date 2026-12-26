/**
 * Test harness for `Updater`: pairs a real migrated data directory with in-memory containers and
 * a scripted `/v1/ready` responder that enforces `BootGuard.refusal`. Every handled request is
 * queued so `driver` advances `TestClock` only after the updater is waiting on its next poll.
 */
import { FileMode } from "@alloco/contract";
import { silent } from "@alloco/core/observability/Logger.ts";
import * as FakeSelfContainers from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { ImageId, type SelfContainer } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import { assert } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";

import * as BootGuard from "./BootGuard.ts";
import * as HostBinary from "./HostBinary.ts";
import * as InstallSettings from "./InstallSettings.ts";
import { FAILED_NAME, OLD_NAME, sha256Of, UPDATE_LABEL } from "./UpdateParts.ts";
import * as Updater from "./Updater.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

const OLD_VERSION = "0.0.9";
const OLD_DIGEST = "sha256:old";
export const OLD_IMAGE = "ghcr.io/xpdustry/alloco@sha256:old";
export const TARGET: Updater.Target = {
  image: "ghcr.io/xpdustry/alloco@sha256:new",
  version: "0.1.0",
  digest: "sha256:new",
};
export const POLL = Duration.seconds(1);
export const imageId = (hex: string) => ImageId.make(`sha256:${hex.repeat(64)}`);
export const IMAGE_ID = imageId("a");
export const OLD_IMAGE_ID = imageId("0");
export const DEADLINE_SECONDS = 20;

const SETTINGS = {
  name: "alloco",
  env: { ALLOCO_DATA_DIR: "/data", ALLOCO_PORT: "4180" },
  mounts: [{ source: "/data", target: "/data", readOnly: false }],
  logDir: "/logs",
} as const;

interface Answered {
  readonly url: string;
  readonly pending: ReadonlySet<unknown>;
}

interface Script {
  newNode: "ready" | "other-build" | "no-engine" | "down";
  crashLoop: boolean;
  oldDown: boolean;
  /** The one path at which the old release serves readiness. Its others are 404. */
  oldReadyPath: string;
  /** Simulates external host tooling overriding the restart policy of started update containers. */
  policyOnStart: "no" | undefined;
  oldBuild: string | undefined;
  oldSurvivesStop: boolean;
  flipAfter: number | undefined;
  writesOnBoot: boolean;
  /** Defects on the Nth (1-based) intercepted host, lock, engine, or HTTP call before executing it. */
  dieAtCall: number | undefined;
  /** Defects immediately after persisting an `update.json` record that satisfies this predicate. */
  dieAfterRecording: ((record: UpdateRecord.UpdateRecord) => boolean) | undefined;
}

interface Shape {
  readonly dataDir: string;
  readonly script: Script;
  readonly answered: Queue.Queue<Answered>;
  /** Records the on-disk update stage each time `store.lock` is released. */
  readonly lockReleases: () => ReadonlyArray<string>;
  readonly calls: () => number;
}

export class UpdateWorld extends Context.Service<UpdateWorld, Shape>()(
  "alloco/system/UpdateWorld",
) {}

type Incoming = Parameters<Parameters<typeof HttpClient.make>[0]>[0];

const json = (request: Incoming, body: unknown) =>
  HttpClientResponse.fromWeb(request, Response.json(body));

const unavailable = (request: Incoming) =>
  HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));

const missing = (request: Incoming) =>
  HttpClientResponse.fromWeb(request, new Response("", { status: 404 }));

const answering = (version: string, buildId: string, engine: boolean) => ({
  version,
  buildId,
  checks: [
    { name: "store", ready: true, detail: "reads" },
    engine
      ? { name: "engine", ready: true, detail: "containerd 2.4.4" }
      : { name: "engine", ready: false, detail: "The container engine is not answering." },
    { name: "gateway", ready: true, detail: "no managed gateway" },
  ],
  observedAt: "2026-12-03T00:00:00.000Z",
});

const ready = (request: Incoming, version: string, buildId: string) =>
  json(request, { status: "ready", ...answering(version, buildId, true) });

const notReady = (request: Incoming, version: string, buildId: string) =>
  HttpClientResponse.fromWeb(
    request,
    Response.json(
      { type: "https://alloco.dev/problems/not-ready", ...answering(version, buildId, false) },
      { status: 503 },
    ),
  );

const encodeSettings = Schema.encodeEffect(UpdateRecord.LaunchSettingsJson);

export const template = Effect.gen(function* () {
  const dataDir = yield* TestStore.dataDir;
  yield* TestStore.boot(TestStore.layer(dataDir))(Effect.void);
  return dataDir;
});

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const STORE_FILES = ["alloco.db", "master.key"];
const OLD_ID = "old-1";

const make = Effect.fn("TestUpdater.make")(function* (
  answered: Queue.Queue<Answered>,
  from: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* TestStore.dataDir;
  const dataDir = `${root}/data`;
  yield* fs.makeDirectory(dataDir, { mode: PRIVATE_DIRECTORY });
  const binDir = `${root}/bin`;
  yield* fs.makeDirectory(binDir);
  yield* fs.writeFileString(`${binDir}/alloco`, OLD_VERSION);
  yield* fs.writeFileString(`${root}/shipped`, TARGET.version);
  if (from === undefined) yield* TestStore.boot(TestStore.layer(dataDir))(Effect.void);
  else {
    yield* Effect.forEach(
      STORE_FILES,
      (file) => fs.copyFile(`${from}/${file}`, `${dataDir}/${file}`),
      { concurrency: 1 },
    );
  }
  const env = { ...SETTINGS.env, ALLOCO_DATA_DIR: dataDir };
  const settings = yield* encodeSettings({ ...SETTINGS, env });
  yield* fs.writeFileString(`${dataDir}/launch.json`, settings);
  const control = yield* FakeSelfContainers.FakeSelfContainersControl;
  const containers = yield* SelfContainers;
  control.addImage(OLD_IMAGE, { id: OLD_IMAGE_ID, repoDigests: [OLD_IMAGE] });
  control.addRemote(OLD_IMAGE, { id: OLD_IMAGE_ID, repoDigests: [OLD_IMAGE] });
  control.seed({
    id: OLD_ID,
    name: "alloco",
    image: OLD_IMAGE,
    imageId: OLD_IMAGE_ID,
    running: true,
    restartPolicy: "always",
    labels: {},
    env: { ...env, ALLOCO_IMAGE_DIGEST: OLD_DIGEST },
  });
  control.addImage(TARGET.image, { id: IMAGE_ID, repoDigests: [TARGET.image] });
  control.addImageFile(IMAGE_ID, "/usr/local/bin/alloco", `${root}/shipped`);
  const script: Script = {
    newNode: "ready",
    oldDown: false,
    oldReadyPath: "/v1/readyz",
    policyOnStart: undefined,
    oldBuild: undefined,
    oldSurvivesStop: false,
    crashLoop: false,
    flipAfter: undefined,
    writesOnBoot: true,
    dieAtCall: undefined,
    dieAfterRecording: undefined,
  };
  let calls = 0;
  const tick = (what: string) =>
    Effect.suspend(() => {
      calls += 1;
      return calls === script.dieAtCall
        ? Effect.die(`crashed at call ${calls}: ${what}`)
        : Effect.void;
    });
  control.onCall((operation) => tick(`engine ${operation}`));
  const isCandidate = (labels: Readonly<Record<string, string>>) => {
    const ticket = labels[UPDATE_LABEL];
    return ticket !== undefined && !ticket.endsWith(".previous");
  };
  const started = new Set<string>();
  control.onStart((container) => {
    if (script.policyOnStart !== undefined && container.labels[UPDATE_LABEL] !== undefined) {
      const { id, restartCount, restarting, ...rest } = container;
      control.seed({ ...rest, id, restartCount, restarting, restartPolicy: script.policyOnStart });
    }
    if (!isCandidate(container.labels) || started.has(container.id)) return Effect.void;
    started.add(container.id);
    if (script.crashLoop) {
      const { id, restartCount: _count, restarting: _restarting, ...rest } = container;
      control.seed({ ...rest, id, restartCount: 2, restarting: true });
    }
    return !script.writesOnBoot
      ? Effect.void
      : Effect.gen(function* () {
          yield* fs.writeFile(`${dataDir}/alloco.db`, new TextEncoder().encode("migrated"), {
            flag: "a",
          });
          yield* fs.writeFileString(`${dataDir}/alloco.db-wal`, "new writes");
        }).pipe(Effect.orDie);
  });

  const host = yield* Host;
  const onDisk = UpdateRecord.read(dataDir).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.provideService(Host, host),
    Effect.orDie,
  );

  const asPrevious = (request: Incoming, node: SelfContainer) => {
    if (script.oldDown && node.labels[UPDATE_LABEL] !== undefined) return unavailable(request);
    if (!request.url.endsWith(script.oldReadyPath)) return missing(request);
    return ready(
      request,
      OLD_VERSION,
      script.oldBuild ?? node.env["ALLOCO_IMAGE_DIGEST"] ?? OLD_VERSION,
    );
  };

  let candidateAnswers = 0;
  const answer = (request: Incoming) =>
    Effect.map(onDisk, (record) => {
      const node = control.all().find((container) => container.running);
      if (node === undefined) return unavailable(request);
      if (BootGuard.refusal(record, node.env["ALLOCO_UPDATE_ID"]) !== undefined) {
        return unavailable(request);
      }
      if (!isCandidate(node.labels)) return asPrevious(request, node);
      const digest = node.env["ALLOCO_IMAGE_DIGEST"] ?? TARGET.version;
      candidateAnswers += 1;
      if (script.flipAfter !== undefined && candidateAnswers > script.flipAfter) {
        return notReady(request, TARGET.version, digest);
      }
      switch (script.newNode) {
        case "down":
          return unavailable(request);
        case "no-engine":
          return notReady(request, TARGET.version, digest);
        case "other-build":
          return ready(request, TARGET.version, "sha256:other");
        case "ready":
          return ready(request, TARGET.version, digest);
      }
    });

  const client = HttpClient.make((request) =>
    Effect.andThen(tick(`${request.method} ${request.url}`), () =>
      Effect.andThen(
        // Yield so the probe's timeout registers on TestClock before snapshotting pending sleeps.
        Effect.andThen(
          Effect.yieldNow,
          TestClock.testClockWith((clock) =>
            Queue.offer(answered, {
              url: request.url,
              pending: new Set(clock.stateUnsafe().sleeps.map(([, latch]) => latch)),
            }),
          ),
        ),
        answer(request),
      ),
    ),
  );

  const releases: Array<string> = [];
  const stageOnDisk = UpdateRecord.read(dataDir).pipe(
    Effect.map(Option.match({ onNone: () => "none", onSome: (record) => record.stage })),
    Effect.provideService(Host, host),
    Effect.orDie,
  );
  const crashingHost = Host.of({
    ...host,
    acquireStoreLock: (path) =>
      Effect.andThen(
        tick(`lock ${path}`),
        path.endsWith("/store.lock")
          ? Effect.andThen(
              host.acquireStoreLock(path),
              Effect.addFinalizer(() =>
                Effect.map(stageOnDisk, (stage) => {
                  releases.push(stage);
                }),
              ),
            )
          : host.acquireStoreLock(path),
      ),
    readFile: (root, relPath, options) =>
      Effect.andThen(tick(`read ${relPath}`), host.readFile(root, relPath, options)),
    removePath: (root, relPath) =>
      Effect.andThen(tick(`remove ${relPath}`), host.removePath(root, relPath)),
    writeFileAt: (root, relPath, content, options) =>
      Effect.andThen(
        tick(`write ${relPath}`),
        host
          .writeFileAt(root, relPath, content, options)
          .pipe(
            Effect.tap(() =>
              relPath === "update.json" && script.dieAfterRecording !== undefined
                ? Effect.flatMap(onDisk, (record) =>
                    record !== undefined && script.dieAfterRecording?.(record) === true
                      ? Effect.die(`crashed once ${record.stage} was recorded`)
                      : Effect.void,
                  )
                : Effect.void,
            ),
          ),
      ),
    writeStreamToFile: (root, relPath, content, options) =>
      Effect.andThen(
        tick(`copy ${relPath}`),
        host.writeStreamToFile(root, relPath, content, options),
      ),
  });

  return {
    world: UpdateWorld.of({
      dataDir,
      script,
      answered,
      lockReleases: () => [...releases],
      calls: () => calls,
    }),
    client,
    host: crashingHost,
    containers: SelfContainers.of({
      ...containers,
      inspect: (id) =>
        Effect.map(containers.inspect(id), (found) =>
          script.oldSurvivesStop && id === OLD_ID
            ? Option.map(found, (container) => ({ ...container, running: true }))
            : found,
        ),
    }),
  };
});

export const layerFrom = (from?: string) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const answered = yield* Queue.unbounded<Answered>();
      const { world, client, host, containers } = yield* make(answered, from);
      return Context.make(UpdateWorld, world).pipe(
        Context.add(HttpClient.HttpClient, client),
        Context.add(Host, host),
        Context.add(SelfContainers, containers),
      );
    }),
  ).pipe(
    Layer.provideMerge(FakeSelfContainers.layer),
    Layer.provideMerge(silent),
    Layer.provide(HostLayer.layer()),
    Layer.provideMerge(TestStore.platform),
  );

export const layer = layerFrom();

/**
 * Waits until `fiber` finishes or registers a new `TestClock` sleep (the next poll) that was not
 * pending when the response was served. Advancing the clock earlier could fire the probe timeout
 * while the response body is still decoding asynchronously.
 */
const pollPending = (fiber: Fiber.Fiber<unknown, unknown>, answered: Answered) =>
  TestClock.testClockWith((clock) =>
    liveUntil(
      () =>
        fiber.pollUnsafe() !== undefined ||
        clock.stateUnsafe().sleeps.some(([, latch]) => !answered.pending.has(latch)),
    ),
  );

const nextTurn = Effect.callback<void>((resume) => {
  setImmediate(() => resume(Effect.void));
});

/**
 * Lets real I/O run until `settled`, checked first and then after each turn of the event loop: a
 * timer would add the kernel's slack to every one of an update's many polls.
 */
export const liveUntil = (settled: () => boolean): Effect.Effect<void> =>
  Effect.suspend(function loop(): Effect.Effect<void> {
    return settled() ? Effect.void : Effect.andThen(nextTurn, Effect.suspend(loop));
  });

export const driver = Effect.map(
  UpdateWorld,
  ({ answered }) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(effect);
        for (;;) {
          const next = yield* Effect.raceFirst(
            Effect.map(Fiber.await(fiber), (exit) => ({ exit })),
            Effect.map(Queue.take(answered), (request) => ({ request })),
          );
          if ("exit" in next) return next.exit;
          yield* pollPending(fiber, next.request);
          yield* TestClock.adjust(POLL);
        }
      }),
);

export const drive = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(driver, (run) => run(effect));

export const UPDATE_ID = "upd-test";
export const PREVIOUS = UpdateRecord.ticketOf(UPDATE_ID, "previous");
const SETTLE_SECONDS = 3;

const runOptions = (
  dataDir: string,
  change: Partial<Updater.RunOptions> = {},
): Updater.RunOptions => ({
  dataDir,
  updateId: UPDATE_ID,
  target: TARGET,
  settingsFile: `${dataDir}/launch.json`,
  deadlineSeconds: DEADLINE_SECONDS,
  settleSeconds: SETTLE_SECONDS,
  container: "alloco",
  pollEvery: POLL,
  stopTimeoutSeconds: 5,
  ...change,
});

/** One updater run to its end: its exit, as the updater container would see it go. */
export const runOnce = Effect.fn("runOnce")(function* (change: Partial<Updater.RunOptions> = {}) {
  const { dataDir } = yield* UpdateWorld;
  return yield* drive(Updater.run(runOptions(dataDir, change)));
});

/** The record, which must be at `stage`. */
export const recordedAt = Effect.fn("recordedAt")(function* (stage: UpdateRecord.Stage) {
  const { dataDir } = yield* UpdateWorld;
  const record = yield* UpdateRecord.read(dataDir);
  if (Option.isNone(record)) return assert.fail("nothing is recorded");
  assert.strictEqual(record.value.stage, stage, record.value.failure ?? undefined);
  return record.value;
});

/** The run died, as the process running it would. */
export const crashes = Effect.fn("crashes")(function* <A, E, R>(
  run: Effect.Effect<Exit.Exit<A, E>, never, R>,
) {
  const exit = yield* run;
  assert.isTrue(Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === "Die"));
});

export const finishes = Effect.fn("finishes")(function* <A, E, R>(
  run: Effect.Effect<Exit.Exit<A, E>, never, R>,
  stage: UpdateRecord.Stage,
) {
  const exit = yield* run;
  assert.isTrue(Exit.isSuccess(exit), `the run ended ${String(exit)}`);
  return yield* recordedAt(stage);
});

/** The new release's binary is never on the host without its marker, not even after a crash. */
export const marked = Effect.gen(function* () {
  const { dataDir } = yield* UpdateWorld;
  const fs = yield* FileSystem.FileSystem;
  const { binary } = InstallSettings.layoutOf(dataDir.slice(0, -"/data".length));
  if ((yield* fs.readFileString(binary)) !== TARGET.version) return;
  const node = yield* HostBinary.nodeOf(binary);
  assert.isTrue(Option.isSome(node));
});

/** The host's `alloco` runs, is `version`, and no copy of another is left. */
const hostRuns = Effect.fn("hostRuns")(function* (version: string) {
  const { dataDir } = yield* UpdateWorld;
  const fs = yield* FileSystem.FileSystem;
  const binDir = InstallSettings.binDirOf(dataDir);
  const files = yield* fs.readDirectory(binDir);
  assert.deepStrictEqual(
    files.filter((file) => file !== "alloco.node"),
    ["alloco"],
  );
  yield* marked;
  const binary = yield* fs.readFileString(`${binDir}/alloco`);
  assert.strictEqual(binary, version);
});

/** The swap left one node, the new one, running under the node's name and restarted by the engine. */
export const swapped = Effect.gen(function* () {
  const containers = yield* FakeSelfContainersControl;
  const node = containers.byName("alloco");
  assert.strictEqual(node?.image, IMAGE_ID);
  assert.isTrue(node?.running);
  assert.strictEqual(node?.restartPolicy, "always");
  assert.deepStrictEqual(node?.mounts, SETTINGS.mounts);
  assert.strictEqual(node?.env["ALLOCO_IMAGE_DIGEST"], TARGET.digest);
  assert.strictEqual(node?.env["ALLOCO_UPDATE_ID"], UPDATE_ID);
  // Its archive workers run from its own image, never the old node's.
  assert.strictEqual(node?.env["ALLOCO_IMAGE"], IMAGE_ID);
  assert.isUndefined(containers.byName(OLD_NAME));
  assert.lengthOf(containers.all(), 1);
  // Nothing rolls a `done` update back: its database copy is gone, the settings copy kept.
  const { dataDir } = yield* UpdateWorld;
  yield* hostRuns(TARGET.version);
  const fs = yield* FileSystem.FileSystem;
  const copies = yield* Effect.forEach(
    [UpdateRecord.DATABASE_COPY, UpdateRecord.SETTINGS_COPY],
    (name) => fs.exists(`${dataDir}/${name}`),
    { concurrency: 1 },
  );
  assert.deepStrictEqual(copies, [false, true]);
});

/**
 * The previous version is back, made again from the launch settings and the image the old node
 * ran, and is the one node left; the store is the copy taken before anything changed.
 */
export const restored = Effect.fn("restored")(function* (record: UpdateRecord.UpdateRecord) {
  const { dataDir } = yield* UpdateWorld;
  const fs = yield* FileSystem.FileSystem;
  const containers = yield* FakeSelfContainersControl;
  const node = containers.byName("alloco");
  assert.deepInclude(node, { image: OLD_IMAGE_ID, running: true, restartPolicy: "always" });
  assert.strictEqual(node?.env["ALLOCO_UPDATE_ID"], PREVIOUS);
  assert.strictEqual(node?.env["ALLOCO_IMAGE_DIGEST"], "sha256:old");
  assert.deepStrictEqual(node?.mounts, SETTINGS.mounts);
  // A candidate that was made stays stopped for its log, and no engine will start it again.
  const failed = containers.byName(FAILED_NAME);
  if (failed !== undefined) assert.deepInclude(failed, { running: false, restartPolicy: "no" });
  assert.lengthOf(containers.all(), failed === undefined ? 1 : 2);
  yield* hostRuns(OLD_VERSION);
  // Without a copy, nothing but the old node ever wrote the store: it stays as that node left it.
  if (record.backup === null) return;
  const database = yield* sha256Of(`${dataDir}/alloco.db`);
  assert.strictEqual(database, record.backup.database);
  // A rolled-back update keeps the copy it restored from.
  const copy = yield* sha256Of(`${dataDir}/${UpdateRecord.DATABASE_COPY}`);
  assert.strictEqual(copy, record.backup.database);
  const sidecars = yield* Effect.forEach(
    ["-wal", "-shm"],
    (suffix) => fs.exists(`${dataDir}/alloco.db${suffix}`),
    { concurrency: 1 },
  );
  assert.deepStrictEqual(sidecars, [false, false]);
});
