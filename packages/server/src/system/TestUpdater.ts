/**
 * Test harness for `Updater`: pairs a real migrated data directory with in-memory containers and
 * a scripted `/v1/ready` responder that enforces `BootGuard.refusal`. Every handled request is
 * queued so `driver` advances `TestClock` only after the updater is waiting on its next poll.
 */
import { FileMode } from "@alloco/contract";
import { silent } from "@alloco/core/observability/Logger.ts";
import {
  EngineConflict,
  type EngineFailure,
  EngineOffline,
} from "@alloco/runtime/engine/EngineErrors.ts";
import * as FakeSelfContainers from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { ImageId, type SelfContainer } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import { HostFsError } from "@alloco/runtime/host/HostErrors.ts";
import { afterAll, assert, beforeAll, describe } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";

import * as BootGuard from "./BootGuard.ts";
import * as HostBinary from "./HostBinary.ts";
import * as InstallSettings from "./InstallSettings.ts";
import { failedLogOf, sha256Of, UPDATE_LABEL } from "./UpdateParts.ts";
import * as Updater from "./Updater.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import * as UpdaterRun from "./UpdaterRun.ts";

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
} as const;

interface Answered {
  readonly url: string;
  readonly pending: ReadonlySet<unknown>;
}

/**
 * containerd starting a container again from labels it read before the updater stopped it: at any
 * call of the updater, or of the one that resumes the update. A removed one can still have a start
 * under way.
 */
interface LateStart {
  readonly who: "candidate" | "old";
  readonly atCall: number;
  /** It writes back the labels from before this many of the updater's last calls to the engine. */
  readonly undoes: number;
  /** It does so again each time this many calls have passed, while the container exists. */
  readonly every?: number;
}

/** Calls of the updater for which a boot that `BootGuard` refuses holds the store. */
const REFUSED_BOOT_CALLS = 5;

interface Script {
  /** containerd does not answer this many inspections, from a call on. */
  blind: { readonly atCall: number; looks: number } | undefined;
  /** The Nth call, if it writes `update.json`, replaces it and then fails to sync the disk. */
  unsyncedAtCall: number | undefined;
  /** The candidate exits for good as it gives its Nth answer. */
  exitsAfter: number | undefined;
  lateStart: LateStart | undefined;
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
  /** What the candidate says at its Nth answer, in place of what this script says: once each. */
  candidateSays: ((answer: number) => "unready" | "silent" | undefined) | undefined;
  writesOnBoot: boolean;
  /** Defects on the Nth (1-based) intercepted host, lock, engine, or HTTP call before executing it. */
  dieAtCall: number | undefined;
  /** Defects immediately after persisting an `update.json` record that satisfies this predicate. */
  dieAfterRecording: ((record: UpdateRecord.UpdateRecord) => boolean) | undefined;
  /**
   * The machine's run was killed: nothing of it reaches the world any more. Its driver takes a
   * call that dies for one without an answer and goes on, which a process that died does not.
   */
  dead: boolean;
}

/** What `takesChange` leaves in the database. */
export const RUNNERS = ["Updater.ts", "the machine"] as const;
type Runner = (typeof RUNNERS)[number];
let runner: Runner = "Updater.ts";

/**
 * The scenarios of `body`, once run by `Updater.ts` and once by the machine with the same steps:
 * both are held to the same ones. The files of one worker share this module, so the choice goes
 * back when a suite has ended.
 */
export const both = (
  name: string,
  body: (by: Runner) => void,
  runners: ReadonlyArray<Runner> = RUNNERS,
) => {
  describe.each(runners)(`${name}, run by %s`, (by) => {
    beforeAll(() => {
      runner = by;
    });
    afterAll(() => {
      runner = "Updater.ts";
    });
    body(by);
  });
};

/** The scenarios of what `Updater.ts` does not do. */
export const byTheMachine = (name: string, body: () => void) => both(name, body, ["the machine"]);

/** Where the two differ by design, a scenario says what it expects of each. */
export const byMachine = () => runner === "the machine";

/** The update as `by` runs it, for a scenario that names who runs it. */
export const runBy = (by: Runner) => (options: Updater.RunOptions) =>
  by === "Updater.ts" ? Updater.run(options) : UpdaterRun.run(options);

export const run = (options: Updater.RunOptions) => runBy(runner)(options);

export const USERS_CHANGE = "a change of a user";

interface Shape {
  readonly dataDir: string;
  /** Where the output of a candidate that failed is kept. */
  readonly failedLog: (updateId: string) => string;
  readonly script: Script;
  /** Ends the run where it is called, as the death of its process would. */
  readonly crashed: (how: string) => Effect.Effect<never>;
  /** Takes back a record that was not synced, as losing power does. */
  readonly powerCut: Effect.Effect<void>;
  /** Someone changes something, if the node takes changes now. Whether it did. */
  readonly takesChange: Effect.Effect<boolean>;
  readonly answered: Queue.Queue<Answered>;
  /** Records the on-disk update stage each time `store.lock` is released. */
  readonly lockReleases: () => ReadonlyArray<string>;
  readonly calls: () => number;
  /** Each stage that `update.json` had. */
  readonly recorded: () => ReadonlyArray<UpdateRecord.Stage>;
  /** The calls that change something: a run killed at another is as if killed at the next of these. */
  readonly changes: () => ReadonlyArray<number>;
  /** The recorded stage each time `BootGuard` let a candidate that started late use the store. */
  readonly lateBoots: () => ReadonlyArray<string>;
  /** Every answer of the candidate: when it gave it, and whether it said ready. */
  readonly looks: () => ReadonlyArray<{ readonly at: number; readonly ready: boolean }>;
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
export const candidateSays = (updateId: string) => `the candidate of ${updateId} cannot start`;

const make = Effect.fn("TestUpdater.make")(function* (
  answered: Queue.Queue<Answered>,
  from: string | undefined,
  on: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = on ?? (yield* TestStore.dataDir);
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
  const logDir = `${root}/logs`;
  yield* fs.makeDirectory(logDir);
  const settings = yield* encodeSettings({ ...SETTINGS, env, logDir });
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
    logPath: `${logDir}/${OLD_ID}.log`,
  });
  control.addImage(TARGET.image, { id: IMAGE_ID, repoDigests: [TARGET.image] });
  control.addImageFile(IMAGE_ID, "/usr/local/bin/alloco", `${root}/shipped`);
  const script: Script = {
    blind: undefined,
    unsyncedAtCall: undefined,
    exitsAfter: undefined,
    lateStart: undefined,
    newNode: "ready",
    oldDown: false,
    oldReadyPath: "/v1/readyz",
    policyOnStart: undefined,
    oldBuild: undefined,
    oldSurvivesStop: false,
    crashLoop: false,
    flipAfter: undefined,
    candidateSays: undefined,
    writesOnBoot: true,
    dieAtCall: undefined,
    dieAfterRecording: undefined,
    dead: false,
  };
  let calls = 0;
  const changes: Array<number> = [];
  let late: Effect.Effect<void> = Effect.void;
  /** The run ends here, as its process would. */
  const crashed = (how: string) =>
    Effect.suspend(() => {
      if (!byMachine()) return Effect.die(how);
      script.dead = true;
      return Effect.interrupt;
    });
  const tick = (what: string) =>
    Effect.suspend(() => {
      if (script.dead) return Effect.interrupt;
      calls += 1;
      if (!/^(?:GET|read|engine (?:inspect|list))/u.test(what)) changes.push(calls);
      return Effect.andThen(
        late,
        calls === script.dieAtCall ? crashed(`crashed at call ${calls}: ${what}`) : Effect.void,
      );
    });
  const before: Array<ReturnType<typeof control.all>> = [];
  control.onCall((operation) =>
    Effect.flatMap(tick(`engine ${operation}`), (): Effect.Effect<void, EngineFailure> => {
      before.push(control.all());
      const { blind } = script;
      if (operation === "inspect" && blind !== undefined) {
        if (calls < blind.atCall || blind.looks === 0) return Effect.void;
        blind.looks -= 1;
        return Effect.andThen(
          sleepsNext(operation),
          EngineOffline.make({ operation, cause: "the model" }),
        );
      }
      if (operation !== "remove" || (!runsLate() && !script.oldSurvivesStop)) {
        return Effect.void;
      }
      return Effect.andThen(
        sleepsNext(operation),
        EngineConflict.make({ operation, detail: "its task still runs" }),
      );
    }),
  );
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
    const says = Effect.orDie(
      fs.writeFileString(container.logPath, candidateSays(container.labels[UPDATE_LABEL] ?? "")),
    );
    if (script.crashLoop) {
      const { id, restartCount: _count, restarting: _restarting, ...rest } = container;
      control.seed({ ...rest, id, restartCount: 2, restarting: true });
    }
    return !script.writesOnBoot
      ? says
      : Effect.gen(function* () {
          yield* says;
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

  /** The container that started late: it boots, then holds the store or waits for its next start. */
  let booted: { readonly id: string; readonly scope: Scope.Closeable; left: number } | undefined;
  const lateBoots: Array<string> = [];
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const isThere = (id: string) => control.all().some((container) => container.id === id);
  const runsLate = () => booted !== undefined && isThere(booted.id);
  const holdsStore = () => booted !== undefined && booted.left > 0;
  const boot = Effect.fn("TestUpdater.boot")(function* (container: SelfContainer) {
    const scope = yield* Scope.make();
    booted = { id: container.id, scope, left: REFUSED_BOOT_CALLS };
    if (isThere(container.id)) {
      control.seed({ ...container, running: true, restarting: false });
      yield* Effect.orDie(fs.writeFileString(container.logPath, "refused", { flag: "a" }));
    }
    const guard = BootGuard.layer({ dataDir, updateId: container.env["ALLOCO_UPDATE_ID"] });
    const exit = yield* Layer.buildWithScope(guard, scope).pipe(
      Effect.provideService(Host, host),
      Effect.provideContext(platform),
      Effect.exit,
    );
    if (Exit.isFailure(exit)) {
      // The guard let go of the lock as it refused: held again until the process would have ended.
      const locked = yield* host
        .acquireStoreLock(`${dataDir}/store.lock`)
        .pipe(Scope.provide(scope), Effect.isSuccess);
      if (!locked) booted.left = 1;
      return;
    }
    booted.left = Number.POSITIVE_INFINITY;
    if (!isCandidate(container.labels)) return;
    lateBoots.push((yield* onDisk)?.stage ?? "none");
    yield* fs
      .writeFile(`${dataDir}/alloco.db`, new TextEncoder().encode("late"), { flag: "a" })
      .pipe(Effect.orDie);
  });
  const ended = Effect.suspend(() => {
    if (booted === undefined) return Effect.void;
    const { id, scope } = booted;
    booted = undefined;
    const container = control.all().find((each) => each.id === id);
    if (container?.running === true) {
      control.seed({ ...container, running: container.watched, restarting: container.watched });
    }
    return Scope.close(scope, Exit.void);
  });
  yield* Effect.addFinalizer(() => ended);
  late = Effect.suspend(() => {
    const at = script.lateStart;
    if (at === undefined) return Effect.void;
    if (holdsStore() && booted !== undefined) {
      booted.left -= 1;
      return booted.left === 0 ? ended : Effect.void;
    }
    const isLate = ({ id, labels }: SelfContainer) =>
      at.who === "old" ? id === OLD_ID : isCandidate(labels);
    const seen = before.map((containers) => containers.find(isLate));
    const target = control.all().find(isLate);
    const isDue =
      calls === at.atCall ||
      (at.every !== undefined && calls > at.atCall && (calls - at.atCall) % at.every === 0);
    if (target === undefined) {
      const gone = seen.findLast((container) => container !== undefined);
      return gone !== undefined && calls === at.atCall ? boot(gone) : Effect.void;
    }
    const wasWatched = target.id === OLD_ID || started.has(target.id);
    if (!wasWatched || (target.running && !target.restarting)) return Effect.void;
    // Once its labels say so again, containerd keeps starting it, until it is stopped again.
    const again = target.watched && calls % (2 * REFUSED_BOOT_CALLS) === 0;
    if (!isDue && !(again && calls > at.atCall)) return Effect.void;
    const stale =
      isDue && at.undoes > 0
        ? (seen.at(-at.undoes) ?? seen.find((container) => container !== undefined))
        : undefined;
    const { name, restartPolicy, watched } = stale ?? target;
    const restartCount = target.restartCount + 1;
    return boot({ ...target, name, restartPolicy, watched, restartCount });
  });

  let candidateAnswers = 0;
  const looks: Array<{ readonly at: number; readonly ready: boolean }> = [];
  const answer = (request: Incoming) =>
    Effect.map(
      Effect.all([onDisk, Clock.currentTimeMillis], { concurrency: 1 }),
      ([record, at]) => {
        const said = <A>(ready: boolean, response: A) => {
          looks.push({ at, ready });
          return response;
        };
        const node = control
          .all()
          .find(
            ({ running, env: { ALLOCO_UPDATE_ID: ticket } }) =>
              running && BootGuard.refusal(record, ticket) === undefined,
          );
        if (node === undefined) return unavailable(request);
        if (holdsStore() && booted?.id !== node.id) {
          // It found the store locked and exited: containerd starts it again.
          control.seed({ ...node, restartCount: node.restartCount + 1 });
          return unavailable(request);
        }
        if (!isCandidate(node.labels)) return asPrevious(request, node);
        const digest = node.env["ALLOCO_IMAGE_DIGEST"] ?? TARGET.version;
        candidateAnswers += 1;
        if (candidateAnswers === script.exitsAfter) {
          control.seed({ ...node, running: false, watched: false });
        }
        const instead = script.candidateSays?.(candidateAnswers);
        if (instead === "silent") return said(false, unavailable(request));
        if (instead === "unready" || candidateAnswers > (script.flipAfter ?? Number.MAX_VALUE)) {
          return said(false, notReady(request, TARGET.version, digest));
        }
        switch (script.newNode) {
          case "down":
            return said(false, unavailable(request));
          case "no-engine":
            return said(false, notReady(request, TARGET.version, digest));
          case "other-build":
            return said(false, ready(request, TARGET.version, "sha256:other"));
          case "ready":
            return said(true, ready(request, TARGET.version, digest));
        }
      },
    );

  /** Tells `driver` that the updater goes on to sleep. */
  const sleepsNext = (url: string) =>
    TestClock.testClockWith((clock) =>
      Queue.offer(answered, {
        url,
        pending: new Set(clock.stateUnsafe().sleeps.map(([, latch]) => latch)),
      }),
    );

  const client = HttpClient.make((request) =>
    Effect.andThen(tick(`${request.method} ${request.url}`), () =>
      Effect.andThen(
        // Yield so the probe's timeout registers on TestClock before snapshotting pending sleeps.
        Effect.andThen(Effect.yieldNow, sleepsNext(request.url)),
        answer(request),
      ),
    ),
  );

  const recorded: Array<UpdateRecord.Stage> = [];
  const releases: Array<string> = [];
  const stageOnDisk = UpdateRecord.read(dataDir).pipe(
    Effect.map(Option.match({ onNone: () => "none", onSome: (record) => record.stage })),
    Effect.provideService(Host, host),
    Effect.orDie,
  );
  const recordFile = `${dataDir}/update.json`;
  const contentNow = Effect.orDie(
    Effect.flatMap(fs.exists(recordFile), (isThere) =>
      isThere ? Effect.asSome(fs.readFile(recordFile)) : Effect.succeedNone,
    ),
  );
  /**
   * `update.json` as a power cut leaves it. As on Linux, a write whose fsync failed stays lost,
   * though later ones of the same directory succeed: only writing the file again puts it there.
   */
  let synced = yield* contentNow;
  const keepsRecord = Effect.map(contentNow, (content) => {
    synced = content;
  });
  const powerCut = Effect.suspend(() =>
    Option.match(synced, {
      onNone: () => fs.remove(recordFile, { force: true }),
      onSome: (content) => fs.writeFile(recordFile, content),
    }),
  ).pipe(Effect.orDie);
  const crashingHost = Host.of({
    ...host,
    acquireStoreLock: (path) =>
      Effect.andThen(
        tick(`lock ${path}`),
        path.endsWith("/store.lock")
          ? Effect.andThen(
              Effect.tapError(host.acquireStoreLock(path), () => sleepsNext(path)),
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
        host.writeFileAt(root, relPath, content, options).pipe(
          Effect.tap(() => {
            const at = calls;
            return relPath !== "update.json"
              ? Effect.void
              : Effect.flatMap(onDisk, (record) => {
                  if (record !== undefined) recorded.push(record.stage);
                  return at === script.unsyncedAtCall
                    ? HostFsError.make({ operation: "write", path: relPath, detail: "EIO" })
                    : keepsRecord;
                });
          }),
          Effect.tap(() =>
            relPath === "update.json" && script.dieAfterRecording !== undefined
              ? Effect.flatMap(onDisk, (record) =>
                  record !== undefined && script.dieAfterRecording?.(record) === true
                    ? crashed(`crashed once ${record.stage} was recorded`)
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

  const takesChange = Effect.gen(function* () {
    if (yield* UpdateRecord.unsettled(dataDir)) return false;
    yield* fs.writeFile(`${dataDir}/alloco.db`, new TextEncoder().encode(USERS_CHANGE), {
      flag: "a",
    });
    return true;
  }).pipe(Effect.provideService(Host, crashingHost), Effect.orDie);

  return {
    world: UpdateWorld.of({
      dataDir,
      failedLog: (updateId) => failedLogOf({ ...SETTINGS, logDir }, updateId),
      script,
      crashed,
      powerCut,
      takesChange,
      answered,
      lockReleases: () => [...releases],
      calls: () => calls,
      recorded: () => [...recorded],
      changes: () => [...changes],
      lateBoots: () => [...lateBoots],
      looks: () => [...looks],
    }),
    client,
    host: crashingHost,
    containers: SelfContainers.of({
      ...containers,
      stop: (id, options) =>
        Effect.andThen(
          containers.stop(id, options),
          Effect.suspend(() => (booted?.id === id ? ended : Effect.void)),
        ),
    }),
  };
});

interface Disk {
  /** The directory to keep the world in, instead of a temporary one. */
  readonly at: string;
  readonly beforeSync: () => void;
}

export const layerFrom = (from?: string, disk?: Disk) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const answered = yield* Queue.unbounded<Answered>();
      const { world, client, host, containers } = yield* make(answered, from, disk?.at);
      return Context.make(UpdateWorld, world).pipe(
        Context.add(HttpClient.HttpClient, client),
        Context.add(Host, host),
        Context.add(SelfContainers, containers),
      );
    }),
  ).pipe(
    Layer.provideMerge(FakeSelfContainers.layer),
    Layer.provideMerge(silent),
    Layer.provide(HostLayer.layer(disk)),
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
    liveUntil(() => {
      if (fiber.pollUnsafe() !== undefined) return true;
      const { timestamp, sleeps } = clock.stateUnsafe();
      // The machine's driver starts a clock for every question, which is no poll: a poll is due
      // in a poll's time.
      const within = byMachine() ? Duration.toMillis(POLL) : Number.POSITIVE_INFINITY;
      return sleeps.some(
        ([due, latch]) => !answered.pending.has(latch) && due - timestamp <= within,
      );
    }),
  );

const nextTurn = Effect.callback<void>((resume) => {
  setImmediate(() => resume(Effect.void));
});

/** Lets real I/O run for `turns` of the event loop. */
export const liveTurns = (turns: number) => Effect.repeat(nextTurn, { times: turns });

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
  ({ answered, script }) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        // A run may end without the sleep it announced, which is not the next run's.
        yield* Queue.clear(answered);
        const fiber = yield* Effect.forkChild(effect);
        for (;;) {
          const next = yield* Effect.raceFirst(
            Effect.map(Fiber.await(fiber), (exit) => ({ exit })),
            Effect.map(Queue.take(answered), (request) => ({ request })),
          );
          if ("exit" in next) {
            // The world is there for whoever looks at it next, and for the next run.
            script.dead = false;
            return next.exit;
          }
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

export const runOptions = (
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
  return yield* drive(run(runOptions(dataDir, change)));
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
  const how = byMachine() ? "Interrupt" : "Die";
  assert.isTrue(Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === how));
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
  assert.lengthOf(containers.all(), 1);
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

interface GoesWrong {
  readonly lateStart?: LateStart | undefined;
  readonly dieAtCall?: number | undefined;
}

/** An update that rolls back, though the updater may be killed on the way: the calls it made. */
export const rollsBack = Effect.fn("rollsBack")(
  function* ({ lateStart, dieAtCall }: GoesWrong) {
    const change = { deadlineSeconds: 15, settleSeconds: 1 };
    const node = yield* UpdateWorld;
    node.script.newNode = "down";
    node.script.crashLoop = true;
    node.script.lateStart = lateStart;
    if (dieAtCall !== undefined) {
      node.script.dieAtCall = dieAtCall;
      yield* crashes(runOnce(change));
    }
    const record = yield* finishes(runOnce(change), "rolled_back");
    const made = { calls: node.calls(), changes: node.changes() };
    assert.isTrue(
      node.lateBoots().every((stage) => stage === "running"),
      "the candidate never uses the store once its update rolls back",
    );
    yield* restored(record);
    const fs = yield* FileSystem.FileSystem;
    const log = yield* fs.readFileString(node.failedLog(UPDATE_ID));
    assert.include(log, candidateSays(UPDATE_ID));
    yield* finishes(runOnce({ target: undefined }), "rolled_back");
    yield* restored(record);
    return made;
  },
  (body, { lateStart: late, dieAtCall }) =>
    Effect.catchCause(body, (cause) =>
      Effect.die(
        `${late?.who ?? "nothing"} starts at call ${late?.atCall}, killed at ${dieAtCall}: ${Cause.pretty(cause)}`,
      ),
    ),
);
