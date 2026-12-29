/**
 * Puts a new release in the place of the node's, or the node's own back when that one fails.
 *
 * 1. The way back is made: a container of the old image, not started. containerd keeps what it
 *    needs while it exists, so going back does not need the image, nor the network.
 * 2. The marker is written (`UpdateRecord.ts`). From here on the node takes no changes.
 * 3. The old node is removed, and the database is copied.
 * 4. The new node starts, and has to stay ready for a while. Up to there, a failure goes back.
 * 5. The copy goes, which accepts the new node. Then `launch.json` gets the release's gateway and
 *    builder images, the host gets its `alloco`, and the marker goes last.
 *
 * Going back removes the new node, puts the copy back, starts the container of step 1 and ends
 * as step 5 does. After a run that broke off, `resume` ends step 5, or else goes back.
 */
import { Ids } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import type { SelfContainer } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import * as OfflineStore from "#store/OfflineStore.ts";

import * as HostBinary from "./HostBinary.ts";
import * as InstallSettings from "./InstallSettings.ts";
import * as Launch from "./Launch.ts";
import { compareVersions } from "./Releases.ts";
import { OfflineFailed } from "./SystemErrors.ts";
import {
  awaitReady,
  copyDurably,
  DATABASE,
  DEFAULT_SETTLE_SECONDS,
  dropSidecars,
  fallen,
  failedAs,
  holdUpdaterLock,
  otherNode,
  refuse,
  refuseUnfinished,
  removeContainer,
  type Timing,
  undecided,
  VERSION_LABEL,
  verifyCopy,
} from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export interface Target {
  readonly image: string;
  readonly version: string;
  readonly digest: string;
  readonly gatewayImage?: string | undefined;
  readonly builderImage?: string | undefined;
}

export interface Options {
  readonly dataDir: string;
  /** The release of the alloco that runs this. It only updates a node of its own. */
  readonly version: string;
  /** Seconds a node has to answer ready. */
  readonly deadlineSeconds?: number | undefined;
  /** For how long the new node must stay ready before it is accepted. */
  readonly settleSeconds?: number | undefined;
  readonly pollEvery?: Duration.Duration | undefined;
  readonly stopTimeoutSeconds?: number | undefined;
}

export interface RunOptions extends Options {
  /** Without one, the node is recreated with the image it runs: a restart, recorded as one. */
  readonly target?: Target | undefined;
  readonly container: string;
  readonly updateId?: string | undefined;
  /** The file `target` is from, for the command a person is shown. */
  readonly manifest?: string | undefined;
}

const refuseRun = (detail: string, command?: string) =>
  Effect.fail(OfflineFailed.make({ detail, ...(command === undefined ? {} : { command }) }));

type Marker = Omit<UpdateRecord.Marker, "format">;

interface Run {
  readonly dataDir: string;
  readonly binDir: string;
  readonly version: string;
  readonly deadlineSeconds: number;
  readonly settleSeconds: number;
  readonly timing: Timing;
  readonly settings: Launch.Settings;
  readonly base: string;
}

const runOf = Effect.fn("Updater.runOf")(function* (options: Options) {
  const path = yield* Path.Path;
  const dataDir = path.resolve(options.dataDir);
  const found = yield* Launch.read(dataDir).pipe(failedAs("settings"));
  if (Option.isNone(found))
    return yield* refuse("settings", `${dataDir}/${Launch.FILE} is missing`);
  const settings = found.value;
  const run: Run = {
    dataDir,
    binDir: InstallSettings.binDirOf(dataDir),
    version: options.version,
    deadlineSeconds: options.deadlineSeconds ?? 60,
    settleSeconds: options.settleSeconds ?? DEFAULT_SETTLE_SECONDS,
    timing: {
      pollEvery: options.pollEvery ?? Duration.seconds(1),
      stopTimeoutSeconds: options.stopTimeoutSeconds ?? 30,
    },
    settings,
    base: Launch.baseUrlOf(settings),
  };
  return run;
});

/** Writes the marker, and says in the log where the update is. */
const mark = Effect.fn("Updater.mark")(function* (run: Run, marker: Marker) {
  const next = { ...marker, release: run.version, updatedAt: yield* Clock.currentTimeMillis };
  yield* UpdateRecord.writeMarker(run.dataDir, next).pipe(failedAs("record"));
  const stage = next.boots === "candidate" ? "running" : "rolling_back";
  const logger = yield* Logger;
  yield* logger.emit("update.stage", { updateId: next.updateId, stage, failure: next.failure });
  return next;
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

/** Waits for a node that containerd started again after it was stopped: `BootGuard` ends it. */
const storeLock = (dataDir: string) =>
  Effect.flatMap(Effect.all([Host, Path.Path], { concurrency: 1 }), ([host, path]) =>
    Bounded.retry(host.acquireStoreLock(path.join(dataDir, "store.lock")), {
      // Many times what a node holds the store for when `BootGuard` refuses it.
      times: 30,
      schedule: Schedule.spaced("1 second"),
      while: ({ _tag }) => _tag === "LockHeld",
    }),
  );

/** Pulls a release's gateway or builder image before the old node stops, so the candidate finds it. */
const releaseImage = Effect.fn("Updater.releaseImage")(function* (ref: string) {
  const containers = yield* SelfContainers;
  const here = yield* containers.inspectImage(ref);
  if (Option.isSome(here)) return;
  yield* containers.pullImage(ref).pipe(
    Effect.catch((error) =>
      OfflineFailed.make({
        detail: `Cannot pull ${ref}: ${error.message}. Pull it on the host first.`,
      }),
    ),
  );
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

const taken = (run: Run, id: ContainerId) =>
  refuse(
    "start",
    `container name ${run.settings.name} is taken by ${id}, which this update did not make. Look at it first with \`alloco node logs ${run.settings.name}\`. Stop and remove it with \`alloco node stop ${run.settings.name}\` and \`alloco node remove ${run.settings.name}\`, then run \`alloco update resume\``,
  );

const isMadeBy = (run: Run, { updateId }: Marker, role: UpdateRecord.Role) => {
  const ticket = UpdateRecord.ticketOf(updateId, role);
  // Another installation on this containerd may have been given the same update ID.
  const dataDir = run.settings.env["ALLOCO_DATA_DIR"];
  return ({ labels, env }: SelfContainer) =>
    labels[Launch.UPDATE_LABEL] === ticket && env["ALLOCO_DATA_DIR"] === dataDir;
};

/** Which releases may do this update. Says what to do instead. */
const refuseVersions = (
  { version, dataDir, container, manifest, target }: RunOptions,
  node: string | undefined,
) => {
  if (node !== version) {
    const command = `${InstallSettings.hostCommandOf(dataDir)} ${manifest === undefined ? `node restart ${container}` : `update node --container ${container} --manifest ${InstallSettings.shellQuote(manifest)}`}`;
    return refuseRun(
      `This node runs alloco ${node ?? "of an unknown version"}, and this updater is ${version}. Only the node's own alloco can update it, and nothing changed. Run this on the host:`,
      command,
    );
  }
  return target !== undefined && (compareVersions(target.version, version) ?? 0) < 0
    ? refuseRun(
        `${target.version} is older than ${version}, which this node runs. An update never goes to an older release, and nothing changed.`,
      )
    : Effect.void;
};

/** The running node, once it is known to be this installation's and of this release. */
const nodeToReplace = Effect.fn("Updater.nodeToReplace")(function* (run: Run, options: RunOptions) {
  const containers = yield* SelfContainers;
  const { settings, dataDir } = run;
  const found = yield* containers.inspect(options.container);
  if (Option.isNone(found) || !found.value.running) {
    return yield* refuseRun(
      `Container ${options.container} is not running. Run \`alloco node start ${options.container}\` before updating.`,
    );
  }
  const old = found.value;
  const other = otherNode(old, dataDir);
  if (other !== undefined) return yield* refuseRun(other);
  const { ALLOCO_DATA_DIR: launchDir } = settings.env;
  if (settings.name !== old.name || launchDir !== dataDir) {
    return yield* refuseRun(
      `${dataDir}/${Launch.FILE} is for container ${settings.name} with the data directory ${launchDir ?? "(none)"}, not for ${old.name}.`,
    );
  }
  const image = yield* containers.inspectImage(old.imageId);
  if (Option.isNone(image)) {
    return yield* refuseRun(
      `The image ${old.imageId} of the running node is gone, so an update could not go back to it. Pull ${old.image} or import it with \`ctr -n alloco images import\` first.`,
    );
  }
  yield* refuseVersions(options, image.value.labels[VERSION_LABEL]);
  return { old, image: image.value };
});

/** The image to start, here and as `target` says. */
export const targetImage = Effect.fn("Updater.targetImage")(function* (
  target: Pick<Target, "image" | "version" | "digest">,
) {
  const containers = yield* SelfContainers;
  yield* releaseImage(target.image);
  const image = yield* containers.inspectImage(target.image);
  const isPinned = Option.exists(
    image,
    ({ id, repoDigests }) =>
      id === target.digest || repoDigests.some((ref) => ref.endsWith(`@${target.digest}`)),
  );
  if (Option.isNone(image) || !isPinned) {
    return yield* refuseRun(`${target.image} is not ${target.digest}`);
  }
  // An older one than it is said to be would not know the marker, and take changes too early.
  const is = image.value.labels[VERSION_LABEL] ?? "of an unknown version";
  if (is !== target.version) {
    return yield* refuseRun(`${target.image} is alloco ${is}, not ${target.version}`);
  }
  return image.value.id;
});

/** Beside the node, so that its name says what it is when an update broke off. */
const previousName = ({ settings }: Run) => `${settings.name}-previous`;

/** Makes the way back: `old` as it runs, not as `launch.json` says. One left before goes first. */
const makePrevious = Effect.fn("Updater.makePrevious")(function* (
  run: Run,
  updateId: string,
  { env: ran, mounts, logPath }: SelfContainer,
  image: Launch.NodeImage,
) {
  const containers = yield* SelfContainers;
  const name = previousName(run);
  const left = yield* containers.inspect(name);
  if (Option.isSome(left)) {
    const { id, labels, env } = left.value;
    if (labels[Launch.UPDATE_LABEL] === undefined || env["ALLOCO_DATA_DIR"] !== run.dataDir) {
      return yield* refuseRun(
        `The container name ${name} is taken. Remove that container with \`alloco node remove ${name}\`.`,
      );
    }
    yield* removeContainer(id, run.timing);
  }
  const logDir = (yield* Path.Path).dirname(logPath);
  const settings = { ...run.settings, env: ran, mounts, logDir };
  const spec = Launch.nodeSpec(settings, image, { updateId, role: "previous" });
  return yield* containers.create({ ...spec, name });
});

const begin = Effect.fn("Updater.begin")(function* (run: Run, options: RunOptions) {
  const { old, image } = yield* nodeToReplace(run, options);
  const digest = old.env["ALLOCO_IMAGE_DIGEST"];
  const target: Target = options.target ?? {
    image: old.image,
    version: run.version,
    digest: digest ?? image.id,
  };
  const imageId = options.target === undefined ? image.id : yield* targetImage(target);
  for (const ref of [target.gatewayImage, target.builderImage]) {
    if (ref !== undefined) yield* releaseImage(ref);
  }
  const busy = yield* busyWith(run.dataDir);
  if (busy !== undefined) return yield* refuseRun(busy);
  const updateId = options.updateId ?? (yield* Ids.unprefixed());
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.ignore(fs.remove(Launch.failedLogOf(run.settings), { force: true }));
  const previousId = yield* makePrevious(run, updateId, old, { id: image.id, digest });
  return yield* mark(run, {
    release: run.version,
    updateId,
    kind: options.target === undefined ? "restart" : "update",
    boots: "candidate",
    oldId: old.id,
    previousId,
    previousDigest: digest ?? null,
    imageId,
    to: {
      version: target.version,
      digest: target.digest,
      ...(target.gatewayImage === undefined ? {} : { gatewayImage: target.gatewayImage }),
      ...(target.builderImage === undefined ? {} : { builderImage: target.builderImage }),
    },
    copies: null,
    failure: null,
    updatedAt: 0,
  });
});

const handOver = Effect.fn("Updater.handOver")(function* (run: Run, marker: Marker) {
  yield* removeContainer(marker.oldId, run.timing);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* storeLock(run.dataDir);
      const busy = yield* busyWith(run.dataDir);
      if (busy !== undefined) return yield* refuse("handover", busy);
      const path = yield* Path.Path;
      const database = path.join(run.dataDir, DATABASE);
      yield* OfflineStore.checkpoint(database);
      const copies = {
        database: yield* copyDurably(database, run.dataDir, UpdateRecord.DATABASE_COPY),
      };
      return yield* mark(run, { ...marker, copies });
    }),
  );
});

/** Starts the new node. When a call breaks it looks again, so that none is made twice. */
const startCandidate = Effect.fn("Updater.startCandidate")(
  function* (run: Run, marker: Marker) {
    const containers = yield* SelfContainers;
    const found = yield* atName(run);
    if (Option.isSome(found)) {
      const { id } = found.value;
      if (isMadeBy(run, marker, "candidate")(found.value)) return yield* containers.start(id);
      return yield* taken(run, id);
    }
    const { updateId, imageId, to } = marker;
    const image = { id: imageId, digest: to.digest };
    const settings = InstallSettings.withReleaseImages(run.settings, to);
    const spec = Launch.nodeSpec(settings, image, { updateId, role: "candidate" });
    const id = yield* containers.create(spec);
    yield* containers.start(id);
  },
  (starting, run) => persistently(run)(starting),
);

/**
 * A boot that failed ends the new node, but the previous one gets another: its boot also fails
 * when the new one, started again by containerd, has the store at that moment.
 */
const nodeOf = (run: Run, role: UpdateRecord.Role) => ({
  ...run,
  ...run.timing,
  name: run.settings.name,
  settleSeconds: role === "candidate" ? run.settleSeconds : 0,
  mayRestart: role === "previous",
});

const check = Effect.fn("Updater.check")(function* (run: Run, marker: Marker) {
  const { kind, to } = marker;
  const unready = yield* awaitReady(nodeOf(run, "candidate"), ({ version, buildId }) =>
    version === to.version && buildId === to.digest
      ? undefined
      : `the node answering runs ${version} (${buildId})`,
  );
  // It can fall and answer again between two looks, or exit right after the last one.
  const found = yield* atName(run);
  const failed = unready ?? fallen(found, false);
  if (failed === undefined) return;
  const what = kind === "restart" ? "The restarted node" : to.version;
  return yield* refuse(
    "check",
    `${what} failed to start: ${failed}. Read its log: ${Launch.failedLogOf(run.settings)}`,
  );
});

/**
 * Ends the update with the node that runs. The copy of the database goes first: from there on
 * nothing is put back, whatever breaks. Writing `update.json` syncs the directory it was in, so a
 * power cut that brings the marker back does not bring the copy back.
 */
const end = Effect.fn("Updater.end")(function* (run: Run, marker: Marker) {
  const host = yield* Host;
  const { updateId, kind, boots, to, failure } = marker;
  const isNew = boots === "candidate";
  const last = {
    updateId,
    kind,
    stage: isNew ? "done" : "rolled_back",
    to: { version: to.version },
    failure,
    updatedAt: yield* Clock.currentTimeMillis,
    next: "none",
  } as const;
  yield* Effect.gen(function* () {
    yield* host.removePath(run.dataDir, UpdateRecord.DATABASE_COPY);
    yield* UpdateRecord.writeLast(run.dataDir, last);
    if (isNew) {
      yield* removeContainer(marker.previousId, run.timing);
      if (kind === "update") {
        const settings = InstallSettings.withReleaseImages(run.settings, to);
        yield* Launch.write(run.dataDir, settings);
        if (yield* HostBinary.isPlaced(run.binDir)) {
          yield* HostBinary.place(run.binDir, marker.imageId);
        }
      }
    }
    yield* UpdateRecord.removeMarker(run.dataDir);
  }).pipe(
    Effect.catch((error) =>
      undecided(
        "end",
        `${isNew ? to.version : "The previous release"} runs, but the node takes no changes until the update is over: ${error.message}. Run \`alloco update resume\``,
      ),
    ),
  );
  const logger = yield* Logger;
  yield* logger.emit("update.stage", { updateId, stage: last.stage, failure });
  return last;
});

/** Removes the new node, whose log stays for whoever wants to know why it failed. */
const removeCandidate = Effect.fn("Updater.removeCandidate")(function* (
  run: Run,
  id: ContainerId,
  logPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const kept = Launch.failedLogOf(run.settings);
  // One that is there is from a run that broke off: the container may have written little since.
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

/** Puts the copy back. Whoever could write the database is gone by then, and the lock is held. */
const restore = Effect.fn("Updater.restore")(function* (
  run: Run,
  copies: NonNullable<Marker["copies"]>,
) {
  const path = yield* Path.Path;
  yield* storeLock(run.dataDir);
  const database = path.join(run.dataDir, UpdateRecord.DATABASE_COPY);
  yield* verifyCopy(database, copies.database);
  yield* dropSidecars(run.dataDir, DATABASE);
  yield* copyDurably(database, run.dataDir, DATABASE);
}, Effect.scoped);

/** Back to the previous node, from whatever a run that broke off left of it. */
const goBack = Effect.fn("Updater.goBack")(function* (run: Run, marker: Marker) {
  const containers = yield* SelfContainers;
  const { oldId, previousId, copies } = marker;
  const found = yield* atName(run);
  if (Option.isSome(found)) {
    const { id, logPath } = found.value;
    if (isMadeBy(run, marker, "candidate")(found.value)) {
      yield* removeCandidate(run, id, logPath);
    } else if (id !== oldId && id !== previousId) return yield* taken(run, id);
  }
  yield* removeContainer(oldId, run.timing);
  const isAccepted = yield* UpdateRecord.isAccepted(run.dataDir, marker);
  if (copies !== null && !isAccepted) {
    const { stopTimeoutSeconds: timeoutSeconds } = run.timing;
    yield* containers.stop(previousId, { timeoutSeconds }).pipe(persistently(run));
    yield* restore(run, copies);
  }
  yield* containers.rename(previousId, run.settings.name).pipe(persistently(run));
  yield* containers.start(previousId).pipe(persistently(run));
  // Where it ran before, whatever launch.json says by now.
  const { env } = yield* Effect.flatMap(atName(run), Effect.fromOption);
  const back = { ...run, base: Launch.baseUrlOf({ ...run.settings, env }) };
  const digest = marker.previousDigest;
  const failed = yield* awaitReady(nodeOf(back, "previous"), ({ version, buildId }) =>
    digest === null || buildId === digest
      ? undefined
      : `the node answering runs ${version} (${buildId}), not the previous build`,
  );
  if (failed !== undefined) {
    return yield* refuse(
      "previous",
      `The previous release is not ready: ${failed}. Run \`alloco node logs ${run.settings.name}\`, then \`alloco update resume\``,
    );
  }
  return yield* end(back, marker);
}, failedAs("rollback"));

/** Tries the candidate, and goes back when it fails. */
const tryCandidate = Effect.fn("Updater.tryCandidate")(function* (run: Run, marker: Marker) {
  let current = marker;
  const failure = yield* Effect.gen(function* () {
    current = yield* handOver(run, current);
    yield* startCandidate(run, current).pipe(failedAs("start"));
    return yield* check(run, current);
  }).pipe(
    failedAs("handover"),
    Effect.as(undefined),
    Effect.catchTags({
      UpdateStepFailed: (error) =>
        error.undecided === true ? Effect.fail(error) : Effect.succeed(error.message),
    }),
  );
  if (failure === undefined) return yield* end(run, current);
  const back = yield* mark(run, { ...current, boots: "previous", failure });
  return yield* goBack(run, back);
});

export const run = Effect.fn("Updater.run")(function* (options: RunOptions) {
  const current = yield* runOf(options);
  yield* holdUpdaterLock(current.dataDir);
  yield* refuseUnfinished(current.dataDir);
  // Whoever lost the answer asks again with the same ID.
  const last = yield* UpdateRecord.readLast(current.dataDir);
  if (Option.isSome(last) && last.value.updateId === options.updateId) return last.value;
  const marker = yield* begin(current, options);
  return yield* tryCandidate(current, marker);
}, Effect.scoped);

/** Ends the update that broke off: with the new release once it was accepted, else by going back. */
export const resume = Effect.fn("Updater.resume")(function* (options: Options) {
  const dataDir = (yield* Path.Path).resolve(options.dataDir);
  yield* holdUpdaterLock(dataDir);
  const found = yield* UpdateRecord.readMarker(dataDir);
  if (Option.isNone(found)) {
    yield* UpdateRecord.readLast(dataDir);
    return yield* refuseRun(`Nothing to resume: ${dataDir} has no update under way.`);
  }
  const marker = found.value;
  const isDone = marker.boots === "candidate" && (yield* UpdateRecord.isAccepted(dataDir, marker));
  const run = yield* runOf(options);
  if (!isDone && marker.release !== run.version) {
    return yield* refuseRun(
      `Alloco ${marker.release} began this update, and this alloco is ${run.version}. Only the alloco that began it can go back, and nothing changed. Run \`alloco update resume\` with that one.`,
    );
  }
  // Written anew in any case: the run that wrote it may have ended before the disk confirmed it.
  if (isDone) {
    const again = yield* mark(run, marker);
    return yield* end(run, again);
  }
  const failure = marker.failure ?? "The updater stopped before the new version was accepted.";
  const back = yield* mark(run, { ...marker, boots: "previous", failure });
  return yield* goBack(run, back);
}, Effect.scoped);
