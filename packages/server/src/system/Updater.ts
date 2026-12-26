/**
 * Swaps the node container to a new release, ending on either a settled candidate or a verified
 * rollback to the previous release.
 *
 * Every node container is constructed solely from `launch.json` and an image ID (`nodeSpec`), so
 * rollback recreates the previous node without relying on the old container still existing.
 * Stages are recorded only after their postcondition is observed (`done` after `/v1/ready` stays
 * healthy for the settle window; `rolled_back` after the previous node answers ready).
 *
 * | stage               | invariant                                                | `alloco update resume` (`run` without a target does the same)          |
 * | ------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------- |
 * | none                | no update recorded                                       | refuses: a target starts one                                           |
 * | `running`, no copy  | old node runs or is removed; only the                    | removes old node, copies store, settings and host binary, continues below |
 * |                     | candidate may boot; no other build wrote the store       |                                                                        |
 * | `running`, copied   | pre-update copies are durable; old node is removed       | starts candidate and waits for settle window -> `done`, else           |
 * |                     |                                                          | transitions to `rolling_back`                                          |
 * | `rolling_back`      | no node may boot; candidate may have modified the store  | removes candidate, restores copies under `store.lock` ->                 |
 * |                     |                                                          | `awaiting_previous`                                                    |
 * | `awaiting_previous` | store holds pre-update copy; only recreated previous     | recreates/starts previous node (pulling image if pruned), waits for    |
 * |                     | node may boot                                            | ready -> `rolled_back`, else stays here and fails                      |
 * | `done`              | candidate stayed ready for the settle period             | removes database copy; succeeds                                        |
 * | `rolled_back`       | previous node answered ready at `updatedAt`              | fails                                                                  |
 */
import * as NodeUtil from "node:util";

import { FileMode, Ids } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { ImageId, type SelfContainer } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as OfflineStore from "#store/OfflineStore.ts";

import * as HostBinary from "./HostBinary.ts";
import * as InstallSettings from "./InstallSettings.ts";
import {
  baseUrlOf,
  copyDurably,
  DATABASE,
  dropSidecars,
  failedLogOf,
  failedAs,
  holdUpdaterLock,
  lacking,
  type NodeImage,
  nodeSpec,
  otherNode,
  probeReady,
  type ReadyAnswer,
  readSettings,
  refuse,
  removeContainer,
  type Timing,
  undecided,
  UPDATE_LABEL,
  verifyCopy,
} from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export interface Target {
  readonly image: string;
  readonly version: string;
  readonly digest: string;
  readonly gatewayImage?: string | undefined;
  readonly builderImage?: string | undefined;
  /** Recreates the node with the image it runs: a restart, recorded as one. */
  readonly restart?: boolean | undefined;
}

export interface RunOptions {
  readonly dataDir: string;
  /** Optional idempotency key; rerunning with an already-finished `updateId` returns that record. */
  readonly updateId?: string | undefined;
  /** Target release to start; omit to resume an unfinished update in `update.json`. */
  readonly target?: Target | undefined;
  readonly settingsFile: string;
  /** Defaults to what the unfinished update was started with, then to 60. */
  readonly deadlineSeconds?: number | undefined;
  /** Duration the candidate must stay ready consecutively before recording `done`. */
  readonly settleSeconds?: number | undefined;
  readonly container: string;
  readonly pollEvery?: Duration.Duration | undefined;
  readonly stopTimeoutSeconds?: number | undefined;
}

class UpdateRefused extends Schema.TaggedError<UpdateRefused>()("UpdateRefused", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const DEFAULT_POLL = Duration.seconds(1);
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const encodeSettings = Schema.encodeEffect(UpdateRecord.LaunchSettingsJson);
const DEFAULT_DEADLINE_SECONDS = 60;
const DEFAULT_STOP_SECONDS = 30;
const DEFAULT_SETTLE_SECONDS = 15;

type Record = UpdateRecord.UpdateRecord;

interface Run {
  readonly dataDir: string;
  readonly binDir: string;
  readonly deadlineSeconds: number;
  readonly settleSeconds: number;
  readonly timing: Timing;
  readonly settings: UpdateRecord.LaunchSettings;
  readonly base: string;
}

const advance = Effect.fn("Updater.advance")(function* (run: Run, next: Record) {
  const stamped: Record = { ...next, updatedAt: yield* Clock.currentTimeMillis };
  yield* UpdateRecord.write(run.dataDir, stamped);
  const logger = yield* Logger;
  yield* logger.emit("update.stage", {
    updateId: stamped.updateId,
    stage: stamped.stage,
    failure: stamped.failure,
  });
  return stamped;
});

const busyWith = Effect.fn("Updater.busyWith")(function* (dataDir: string) {
  const path = yield* Path.Path;
  const unfinished = yield* OfflineStore.unfinishedOperations(path.join(dataDir, DATABASE));
  if (unfinished.length === 0) return undefined;
  const named = unfinished.map(
    (operation) => `${operation.id} (${operation.kind}, ${operation.state})`,
  );
  return `${unfinished.length} unfinished operation(s): ${named.join(", ")}. Wait for them to finish or abandon them first.`;
});

const updaterLock = (dataDir: string) =>
  holdUpdaterLock(dataDir).pipe(
    Effect.catchTags({
      LockHeld: () =>
        UpdateRefused.make({
          detail: `another updater or installer is running against ${dataDir}`,
        }),
    }),
  );

/** Many times what a node holds the store for when `BootGuard` refuses it. */
const LOCK_WAIT = { times: 30, schedule: Schedule.spaced("1 second") };

/** Waits for a node that containerd started again after it was stopped: `BootGuard` ends it. */
const storeLock = (dataDir: string) =>
  Effect.flatMap(Effect.all([Host, Path.Path], { concurrency: 1 }), ([host, path]) =>
    Bounded.retry(host.acquireStoreLock(path.join(dataDir, "store.lock")), {
      ...LOCK_WAIT,
      while: ({ _tag }) => _tag === "LockHeld",
    }),
  );

const decodeImageId = Schema.decodeUnknownOption(ImageId);

/**
 * The node's image by its digest, so that a rollback can pull it again though its tag has moved.
 * The image must be here: its container, which kept it, goes before the update is checked.
 */
const pinnedImage = Effect.fn("Updater.pinnedImage")(function* (image: string, id: ImageId) {
  const containers = yield* SelfContainers;
  const here = yield* containers.inspectImage(id);
  if (Option.isNone(here)) {
    return yield* UpdateRefused.make({
      detail: `The image ${id} of the running node is gone, so a rollback could not start it again. Pull ${image} or import it with \`ctr -n alloco images import\` first.`,
    });
  }
  if (image.includes("@sha256:")) return image;
  const { repoDigests } = here.value;
  const isSameRepository = (ref: string) => image.startsWith(`${ref.slice(0, ref.indexOf("@"))}:`);
  return repoDigests.find(isSameRepository) ?? repoDigests[0] ?? image;
});

/** Pulls a release's gateway or builder image before the old node stops, so the candidate finds it. */
const releaseImage = Effect.fn("Updater.releaseImage")(function* (ref: string) {
  const containers = yield* SelfContainers;
  const here = yield* containers.inspectImage(ref);
  if (Option.isSome(here)) return;
  yield* containers.pullImage(ref).pipe(
    Effect.catch((error) =>
      UpdateRefused.make({
        detail: `Cannot pull ${ref}: ${error.message}. Pull it on the host first.`,
      }),
    ),
  );
});

/** The running node, once it is known to be this installation's and possible to roll back to. */
const nodeToReplace = Effect.fn("Updater.nodeToReplace")(function* (
  options: RunOptions,
  settings: UpdateRecord.LaunchSettings,
) {
  const containers = yield* SelfContainers;
  const path = yield* Path.Path;
  const old = yield* containers.inspect(options.container);
  if (Option.isNone(old) || !old.value.running) {
    return yield* UpdateRefused.make({
      detail: `Container ${options.container} is not running. Run \`alloco node start ${options.container}\` before updating.`,
    });
  }
  const other = otherNode(old.value, path.resolve(options.dataDir));
  if (other !== undefined) return yield* UpdateRefused.make({ detail: other });
  const { ALLOCO_DATA_DIR: launchDir } = settings.env;
  if (settings.name !== old.value.name || launchDir !== old.value.env["ALLOCO_DATA_DIR"]) {
    return yield* UpdateRefused.make({
      detail: `${options.settingsFile} is for container ${settings.name} with the data directory ${launchDir ?? "(none)"}, not for ${old.value.name} with ${path.resolve(options.dataDir)}. Name the settings of this node with --settings-file.`,
    });
  }
  const imageId = decodeImageId(old.value.imageId);
  if (Option.isNone(imageId)) {
    return yield* UpdateRefused.make({
      detail: `Cannot roll back container ${options.container}. Its image ID ${old.value.imageId} is invalid.`,
    });
  }
  const image = yield* pinnedImage(old.value.image, imageId.value);
  return { old: old.value, imageId: imageId.value, image };
});

const begin = Effect.fn("Updater.begin")(function* (
  options: RunOptions,
  target: Target,
  settings: UpdateRecord.LaunchSettings,
) {
  const containers = yield* SelfContainers;
  yield* releaseImage(target.image);
  const image = yield* containers.inspectImage(target.image);
  if (Option.isNone(image)) {
    return yield* UpdateRefused.make({
      detail: `${target.image} is not on this node. Pull it first.`,
    });
  }
  const pinned =
    image.value.id === target.digest ||
    image.value.repoDigests.some((ref) => ref.endsWith(`@${target.digest}`));
  if (!pinned)
    return yield* UpdateRefused.make({ detail: `${target.image} is not ${target.digest}` });
  const { old, imageId: oldImage, image: fromImage } = yield* nodeToReplace(options, settings);
  // Before anything is recorded or stopped: a restart that changed the image would be an update
  // nobody checked, recorded as a restart.
  if (target.restart === true && image.value.id !== oldImage) {
    return yield* UpdateRefused.make({
      detail: `${target.image} is ${image.value.id}, but a restart recreates the node with the image it runs (${oldImage}). Update to change the image.`,
    });
  }
  const busy = yield* busyWith(options.dataDir);
  if (busy !== undefined) return yield* UpdateRefused.make({ detail: busy });
  for (const ref of [target.gatewayImage, target.builderImage]) {
    if (ref !== undefined) yield* releaseImage(ref);
  }
  const updateId = options.updateId ?? (yield* Ids.unprefixed());
  const label = old.labels[UPDATE_LABEL];
  if (label === updateId || label === UpdateRecord.ticketOf(updateId, "previous")) {
    return yield* UpdateRefused.make({
      detail: `Update ID ${updateId} is already in use by the running node. Choose a new ID.`,
    });
  }
  const now = yield* Clock.currentTimeMillis;
  const record: Record = {
    updateId,
    ...(target.restart === true ? { kind: "restart" as const } : {}),
    stage: "running",
    from: {
      containerId: old.id,
      name: old.name,
      image: fromImage,
      imageId: oldImage,
      digest: old.env["ALLOCO_IMAGE_DIGEST"] ?? null,
    },
    to: {
      image: target.image,
      version: target.version,
      digest: target.digest,
      ...(target.gatewayImage === undefined ? {} : { gatewayImage: target.gatewayImage }),
      ...(target.builderImage === undefined ? {} : { builderImage: target.builderImage }),
    },
    imageId: image.value.id,
    settingsFile: options.settingsFile,
    backup: null,
    failure: null,
    ...(options.deadlineSeconds === undefined ? {} : { deadlineSeconds: options.deadlineSeconds }),
    startedAt: now,
    updatedAt: now,
  };
  return record;
});

/** Asks containerd again for a while: a call that breaks says nothing about the containers. */
const persistently =
  ({ timing }: Run) =>
  <A, E extends { readonly _tag: string }, R>(ask: Effect.Effect<A, E, R>) =>
    Bounded.retry(ask, {
      times: 5,
      schedule: Schedule.spaced(timing.pollEvery),
      while: ({ _tag }) => _tag === "EngineOffline" || _tag === "EngineError",
    });

const atName = Effect.fn("Updater.atName")(function* (run: Run) {
  const containers = yield* SelfContainers;
  return yield* containers.inspect(run.settings.name).pipe(
    persistently(run),
    Effect.catch((error) =>
      undecided(
        "inspect",
        `containerd does not say how container ${run.settings.name} is: ${error.message}. The update is not finished. Once containerd answers, run \`alloco update resume\``,
      ),
    ),
  );
});

const isMadeBy = (run: Run, record: Record, role: UpdateRecord.Role) => {
  const ticket = UpdateRecord.ticketOf(record.updateId, role);
  // Another installation on this containerd may have been given the same update ID.
  const dataDir = run.settings.env["ALLOCO_DATA_DIR"];
  return ({ labels, env }: SelfContainer) =>
    labels[UPDATE_LABEL] === ticket && env["ALLOCO_DATA_DIR"] === dataDir;
};

/** Removes the candidate, whose log stays for whoever wants to know why it failed. */
const removeCandidate = Effect.fn("Updater.removeCandidate")(function* (run: Run, record: Record) {
  const fs = yield* FileSystem.FileSystem;
  const named = yield* atName(run);
  const found = Option.filter(named, isMadeBy(run, record, "candidate"));
  if (Option.isNone(found)) return;
  const { id, logPath } = found.value;
  const kept = failedLogOf(run.settings, record.updateId);
  const isMoved = yield* fs.exists(kept).pipe(
    Effect.flatMap((isKept) => (isKept ? Effect.void : fs.rename(logPath, kept))),
    Effect.as(true),
    Effect.catch((error) =>
      Effect.as(
        Effect.logWarning(`the log of the failed release stays at ${logPath}: ${error.message}`),
        false,
      ),
    ),
  );
  yield* removeContainer(id, run.timing, { keepLog: !isMoved });
});

const handOver = Effect.fn("Updater.handOver")(function* (run: Run, record: Record) {
  const path = yield* Path.Path;
  // Never started again: a rollback makes the previous node anew, from its image.
  yield* removeContainer(record.from.containerId, run.timing);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* storeLock(run.dataDir);
      const busy = yield* busyWith(run.dataDir);
      if (busy !== undefined) return yield* refuse("handover", busy);
      const database = path.join(run.dataDir, DATABASE);
      yield* OfflineStore.checkpoint(database);
      const binary =
        record.kind === "restart" ? Option.none<string>() : yield* HostBinary.keep(run.binDir);
      const backup = {
        database: yield* copyDurably(database, run.dataDir, UpdateRecord.DATABASE_COPY),
        settings: yield* copyDurably(record.settingsFile, run.dataDir, UpdateRecord.SETTINGS_COPY),
        ...Option.match(binary, { onNone: () => ({}), onSome: (sha256) => ({ binary: sha256 }) }),
      };
      return yield* advance(run, { ...record, backup });
    }),
  );
});

/**
 * Starts the container for `role`, creating it if absent. Refuses without touching any other
 * container that holds `settings.name`. When a call breaks it looks again, so a container that was
 * created after all is found and not made twice.
 */
const ensureNode = Effect.fn("Updater.ensureNode")(
  function* (run: Run, record: Record, role: UpdateRecord.Role, image: NodeImage) {
    const containers = yield* SelfContainers;
    const found = yield* atName(run);
    if (Option.isSome(found)) {
      if (isMadeBy(run, record, role)(found.value)) return yield* containers.start(found.value.id);
      return yield* refuse(
        "start",
        `container name ${run.settings.name} is taken by ${found.value.id}, which this update did not make. Look at it first with \`alloco node logs ${run.settings.name}\`, then stop it with \`alloco node stop ${run.settings.name}\`. If you need it, run \`alloco node rename ${run.settings.name} NAME\`, else \`alloco node remove ${run.settings.name}\`. Then run \`alloco update resume\``,
      );
    }
    const id = yield* containers.create(
      nodeSpec(run.settings, image, { updateId: record.updateId, role }),
    );
    yield* containers.start(id);
  },
  (starting, run) => persistently(run)(starting),
);

/** Uses the monotonic clock so wall-clock jumps mid-update cannot shift deadlines. */
const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));

/**
 * Why the started container will not get ready. A start resets `restartCount`, so any nonzero count
 * means a boot failed. That ends a candidate, but the previous node gets another: its boot also
 * fails when the candidate, started again by containerd, has the store at that moment.
 */
const exited = Effect.fn("Updater.exited")(function* (run: Run, role: UpdateRecord.Role) {
  const containers = yield* SelfContainers;
  const found = yield* containers
    .inspect(run.settings.name)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (found === undefined) return undefined;
  if (Option.isNone(found)) return "the new container is missing";
  const { running, restarting, restartCount } = found.value;
  if (restartCount > 0 && role === "candidate") {
    return `the container restarted ${restartCount} time(s) during startup`;
  }
  return running || restarting ? undefined : "the container exited during startup";
});

const awaitReady = Effect.fn("Updater.awaitReady")(function* (
  run: Run,
  role: UpdateRecord.Role,
  settleSeconds: number,
  wrong: (answer: ReadyAnswer) => string | undefined,
) {
  const deadline = (yield* monotonicMillis) + run.deadlineSeconds * 1000;
  const settle = settleSeconds * 1000;
  const endOf = (readySince: number | undefined) =>
    readySince === undefined ? deadline : Math.max(deadline, readySince + settle);
  let seen = "it never answered";
  let readySince: number | undefined;
  // oxlint-disable-next-line alloco/no-span-around-loop -- ends at its deadline, a few minutes at most.
  for (;;) {
    const within = Math.max(endOf(readySince) - (yield* monotonicMillis), 1000);
    const answer = yield* probeReady(run.base, Duration.millis(within));
    const at = yield* monotonicMillis;
    const missing = Option.match(answer, {
      onNone: () => "it does not answer",
      onSome: (found) => wrong(found) ?? (found.ready ? undefined : lacking(found)),
    });
    if (missing === undefined) {
      readySince ??= at;
      if (at - readySince >= settle) return undefined;
    } else {
      readySince = undefined;
      seen = missing;
      const gone = yield* exited(run, role);
      if (gone !== undefined) return gone;
    }
    if (at >= endOf(readySince)) {
      return readySince === undefined
        ? `after ${run.deadlineSeconds}s, ${seen}`
        : `it was ready, but not for ${settleSeconds}s in a row`;
    }
    yield* Effect.sleep(run.timing.pollEvery);
  }
});

/**
 * A candidate can crash and answer again between two polls, or exit right after the last one: only
 * its container shows either. So the candidate must be seen running before the update is done.
 */
const restarted = Effect.fn("Updater.restarted")(function* (run: Run, record: Record) {
  const found = yield* atName(run);
  const ticket = UpdateRecord.ticketOf(record.updateId, "candidate");
  if (Option.isNone(found) || found.value.labels[UPDATE_LABEL] !== ticket) {
    return "its container was removed while it was checked";
  }
  const { running, restarting, restartCount } = found.value;
  if (restartCount > 0) {
    return `the container restarted ${restartCount} time(s) while it was checked`;
  }
  return running && !restarting ? undefined : "the container exited while it was checked";
});

const check = Effect.fn("Updater.check")(function* (run: Run, record: Record) {
  const unready = yield* awaitReady(run, "candidate", run.settleSeconds, ({ version, buildId }) =>
    version === record.to.version && buildId === record.to.digest
      ? undefined
      : `the node answering runs ${version} (${buildId})`,
  );
  const failed = unready ?? (yield* restarted(run, record));
  if (failed === undefined) return;
  const what = record.kind === "restart" ? "The restarted node" : record.to.version;
  return yield* refuse(
    "check",
    `${what} failed to start: ${failed}. Read its log: ${failedLogOf(run.settings, record.updateId)}`,
  );
});

const dropDatabaseCopy = Effect.fn("Updater.dropDatabaseCopy")(function* (run: Run) {
  const host = yield* Host;
  yield* host.removePath(run.dataDir, UpdateRecord.DATABASE_COPY);
  yield* dropSidecars(run.dataDir, UpdateRecord.DATABASE_COPY);
});

/** Someone on the host may have changed the policy during the update. */
const restartAlways = Effect.fn("Updater.restartAlways")(function* (run: Run) {
  const containers = yield* SelfContainers;
  const node = yield* atName(run);
  if (Option.isNone(node) || node.value.restartPolicy === "always") return;
  yield* containers.setRestartPolicy(node.value.id, "always").pipe(persistently(run));
});

/** Only called once `record` is on disk: that the copy is gone tells the node so. */
const clear = Effect.fn("Updater.clear")(function* (run: Run, record: Record) {
  yield* restartAlways(run).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        `Container ${run.settings.name} may not restart automatically: ${error.message}. Run \`alloco node start ${run.settings.name}\``,
      ),
    ),
  );
  yield* HostBinary.drop(run.binDir).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`the copy of the previous alloco stays in ${run.binDir}: ${error.message}`),
    ),
  );
  if (record.stage !== "done") return;
  yield* dropDatabaseCopy(run).pipe(
    Effect.catch((error) =>
      undecided(
        "done",
        `${record.to.version} runs, but the node takes no changes until ${run.dataDir}/${UpdateRecord.DATABASE_COPY} is removed, which failed: ${error.message}. Check the disk, then run \`alloco update resume\``,
      ),
    ),
  );
});

/**
 * Sets the release's gateway and builder images in `launch.json` once its pre-update copy is
 * durable, so a rollback restores the previous images with the rest of the settings.
 */
const releaseSettings = Effect.fn("Updater.releaseSettings")(function* (run: Run, record: Record) {
  const settings = InstallSettings.withReleaseImages(run.settings, record.to);
  if (NodeUtil.isDeepStrictEqual(settings, run.settings)) return run;
  const host = yield* Host;
  const path = yield* Path.Path;
  const text = yield* encodeSettings(settings);
  yield* host.writeFileAt(
    path.dirname(record.settingsFile),
    path.basename(record.settingsFile),
    new TextEncoder().encode(`${text}\n`),
    { mode: PRIVATE_FILE },
  );
  return { ...run, settings };
});

const startAndCheck = Effect.fn("Updater.startAndCheck")(function* (before: Run, record: Record) {
  const run = yield* releaseSettings(before, record).pipe(failedAs("settings"));
  // Before the candidate starts: whoever resumes this update by hand does so with its own release.
  if (record.backup?.binary !== undefined) {
    yield* HostBinary.place(run.binDir, record.imageId).pipe(failedAs("binary"));
  }
  yield* ensureNode(run, record, "candidate", {
    id: record.imageId,
    digest: record.to.digest,
  }).pipe(failedAs("start"));
  yield* check(run, record);
  const done = yield* advance(run, { ...record, stage: "done" }).pipe(failedAs("done"));
  yield* clear(run, done);
  return done;
});

const previousImage = Effect.fn("Updater.previousImage")(function* (run: Run, record: Record) {
  const containers = yield* SelfContainers;
  const { image, imageId, digest } = record.from;
  const wanted: NodeImage = { id: imageId, digest: digest ?? undefined };
  const here = yield* containers.inspectImage(imageId).pipe(persistently(run));
  if (Option.isSome(here)) return wanted;
  // Only a digest-pinned reference guarantees pulling the exact previous image.
  if (image.includes("@sha256:")) {
    yield* containers.pullImage(image).pipe(
      Bounded.retry({
        times: 5,
        schedule: Schedule.spaced(run.timing.pollEvery),
        while: ({ _tag }) => _tag === "EngineOffline",
      }),
      Effect.ignore,
    );
    const pulled = yield* containers.inspectImage(image).pipe(persistently(run));
    if (Option.isSome(pulled) && pulled.value.id === imageId) return wanted;
  }
  return yield* refuse(
    "previous",
    `the previous image ${imageId} is gone from this node: pull it again (ctr -n alloco images pull ${image}) or, if no registry has it, import it (ctr -n alloco images import FILE), then run \`alloco update resume\``,
  );
});

const revive = Effect.fn("Updater.revive")(function* (run: Run, record: Record) {
  const settings = yield* readSettings(record.settingsFile);
  const revived: Run = { ...run, settings, base: baseUrlOf(settings) };
  const image = yield* previousImage(run, record);
  yield* ensureNode(revived, record, "previous", image);
  const { digest } = record.from;
  const failed = yield* awaitReady(revived, "previous", 0, ({ version, buildId }) =>
    digest === null || buildId === digest
      ? undefined
      : `the node answering runs ${version} (${buildId}), not the previous build`,
  );
  if (failed !== undefined) {
    return yield* refuse(
      "previous",
      `The previous release is not ready: ${failed}. Run \`alloco node logs ${settings.name}\`, then \`alloco update resume\``,
    );
  }
  if (record.backup?.binary !== undefined) {
    yield* HostBinary.restore(run.binDir, record.backup.binary);
  }
  const rolledBack = yield* advance(run, { ...record, stage: "rolled_back" });
  yield* clear(run, rolledBack);
  return rolledBack;
});

const restore = Effect.fn("Updater.restore")(function* (run: Run, record: Record) {
  const path = yield* Path.Path;
  yield* removeCandidate(run, record);
  yield* removeContainer(record.from.containerId, run.timing);
  const backup = record.backup;
  if (backup !== null) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* storeLock(run.dataDir);
        const databaseCopy = path.join(run.dataDir, UpdateRecord.DATABASE_COPY);
        const settingsCopy = path.join(run.dataDir, UpdateRecord.SETTINGS_COPY);
        yield* verifyCopy(databaseCopy, backup.database);
        yield* verifyCopy(settingsCopy, backup.settings);
        yield* dropSidecars(run.dataDir, DATABASE);
        yield* copyDurably(databaseCopy, run.dataDir, DATABASE);
        yield* copyDurably(
          settingsCopy,
          path.dirname(record.settingsFile),
          path.basename(record.settingsFile),
        );
      }),
    );
  }
  return yield* advance(run, { ...record, stage: "awaiting_previous" });
});

const rollBack = Effect.fn("Updater.rollBack")(function* (run: Run, record: Record) {
  const awaiting = record.stage === "awaiting_previous" ? record : yield* restore(run, record);
  return yield* revive(run, awaiting);
}, failedAs("rollback"));

const proceed = Effect.fn("Updater.proceed")(function* (run: Run, record: Record) {
  return yield* Effect.gen(function* () {
    const copied = record.backup === null ? yield* handOver(run, record) : record;
    return yield* startAndCheck(run, copied);
  }).pipe(
    failedAs("handover"),
    Effect.catchTags({
      UpdateStepFailed: (error) =>
        Effect.gen(function* () {
          if (error.undecided === true) return yield* error;
          // A write that failed may still have replaced the record: `backup` is set, or it is done.
          const onDisk = yield* UpdateRecord.read(run.dataDir);
          const current = Option.getOrElse(onDisk, () => record);
          if (UpdateRecord.isFinal(current.stage)) {
            // Whoever read it uses the node by now: rolling back would undo their changes.
            return yield* refuse(
              "done",
              `${current.to.version} runs, but the disk may lose the record of it: ${error.detail}. Check the disk, then run \`alloco update resume\``,
            );
          }
          const rolling = yield* advance(run, {
            ...current,
            stage: "rolling_back",
            failure: current.failure ?? error.message,
          });
          return yield* rollBack(run, rolling);
        }).pipe(failedAs("rollback")),
    }),
  );
});

const forward = Effect.fn("Updater.forward")(function* (run: Run, record: Record) {
  // The run that wrote it may have ended before the disk confirmed it. Written anew, as an fsync
  // alone can succeed after one that failed, with the record still lost.
  yield* UpdateRecord.write(run.dataDir, record).pipe(failedAs("record"));
  switch (record.stage) {
    case "running":
      return yield* proceed(run, record);
    case "rolling_back":
    case "awaiting_previous":
      return yield* rollBack(run, record);
    case "done":
    case "rolled_back":
      yield* clear(run, record);
      return record;
  }
});

const sameTarget = (record: Record, target: Target) =>
  (record.kind === "restart") === (target.restart === true) &&
  record.to.image === target.image &&
  record.to.version === target.version &&
  record.to.digest === target.digest &&
  record.to.gatewayImage === target.gatewayImage &&
  record.to.builderImage === target.builderImage;

const runOf = Effect.fn("Updater.runOf")(function* (
  options: RunOptions,
  settingsFile: string,
  record?: Record,
) {
  const path = yield* Path.Path;
  // Fall back to this update's own copy, and only when launch.json is missing: another update's may
  // be old, and the update could not copy what is not there once the node is gone.
  const settings = yield* readSettings(settingsFile).pipe(
    Effect.catchIf(
      (error) =>
        record !== undefined &&
        record.backup !== null &&
        error._tag === "PlatformError" &&
        error.reason._tag === "NotFound",
      () => readSettings(path.join(options.dataDir, UpdateRecord.SETTINGS_COPY)),
    ),
    failedAs("settings"),
  );
  const run: Run = {
    dataDir: options.dataDir,
    binDir: InstallSettings.binDirOf(path.resolve(options.dataDir)),
    deadlineSeconds: options.deadlineSeconds ?? record?.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS,
    settleSeconds: options.settleSeconds ?? DEFAULT_SETTLE_SECONDS,
    timing: {
      pollEvery: options.pollEvery ?? DEFAULT_POLL,
      stopTimeoutSeconds: options.stopTimeoutSeconds ?? DEFAULT_STOP_SECONDS,
    },
    settings,
    base: baseUrlOf(settings),
  };
  return run;
});

/**
 * Refuses an unfinished update from where its recorded paths do not reach, such as the host for one
 * started in a container: past this point a missing settings file reads as a failed update, which
 * would roll a healthy one back and then fail to restore it.
 */
const refuseElsewhere = Effect.fn("Updater.refuseElsewhere")(function* (
  dataDir: string,
  record: Record,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { settingsFile } = record;
  if (path.resolve(path.dirname(settingsFile)) === path.resolve(dataDir)) return;
  if (yield* fs.exists(settingsFile)) return;
  return yield* UpdateRefused.make({
    detail: `Update ${record.updateId} cannot find the recorded settings at ${settingsFile}. Nothing changed. Resume with the original directories: \`alloco update resume\``,
  });
});

export const run = Effect.fn("Updater.run")(function* (options: RunOptions) {
  yield* updaterLock(options.dataDir);
  const found = yield* UpdateRecord.read(options.dataDir);
  if (Option.isSome(found)) {
    const record = found.value;
    if (!UpdateRecord.isFinal(record.stage)) {
      yield* refuseElsewhere(options.dataDir, record);
      const current = yield* runOf(options, record.settingsFile, record);
      if (options.target !== undefined && !sameTarget(record, options.target)) {
        return yield* UpdateRefused.make({
          detail: `Update ${record.updateId} to ${record.to.version} is ${record.stage}. Run \`alloco update resume\` to finish it first.`,
        });
      }
      return yield* forward(current, record);
    }
    // A new update leaves it alone: its own settings have not been checked yet.
    if (options.target === undefined || options.updateId === record.updateId) {
      const current = yield* runOf(options, options.settingsFile, record);
      return yield* forward(current, record);
    }
  }
  if (options.target === undefined) {
    return yield* UpdateRefused.make({
      detail: "No update in progress. Provide the target image, version and digest to start one.",
    });
  }
  const current = yield* runOf(options, options.settingsFile);
  const record = yield* begin(options, options.target, current.settings);
  const running = yield* advance(current, record).pipe(failedAs("record"));
  if (Option.isSome(found)) {
    const fs = yield* FileSystem.FileSystem;
    const log = failedLogOf(current.settings, found.value.updateId);
    yield* Effect.ignore(fs.remove(log, { force: true }));
  }
  return yield* proceed(current, running);
}, Effect.scoped);
