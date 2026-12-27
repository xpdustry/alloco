/**
 * Puts a new release in the place of the node's, or the node's own back when that one fails.
 *
 * 1. The way back is made: a container of the old image, not started. containerd keeps what it
 *    needs while it exists, so going back does not need the image, nor the network.
 * 2. The marker is written (`UpdateRecord.ts`). From here on the node takes no changes.
 * 3. The old node is removed, and the database and `launch.json` are copied.
 * 4. The new node starts, and has to stay ready for a while. Up to there, a failure goes back.
 * 5. The copy of the database goes, which accepts the new node, then the host gets its `alloco`,
 *    and the marker goes last.
 *
 * Going back removes the new node, puts the copies back, starts the container of step 1 and ends
 * as step 5 does. A run that broke off is not continued by itself: `resume` does, from the marker.
 */
import { FileMode, Ids } from "@alloco/contract";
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
import * as Schema from "effect/Schema";

import * as OfflineStore from "#store/OfflineStore.ts";

import * as HostBinary from "./HostBinary.ts";
import * as InstallSettings from "./InstallSettings.ts";
import { compareVersions } from "./Releases.ts";
import {
  baseUrlOf,
  copyDurably,
  DATABASE,
  DEFAULT_SETTLE_SECONDS,
  dropSidecars,
  failedLogOf,
  failedAs,
  holdUpdaterLock,
  lacking,
  LAUNCH_FILE,
  monotonicMillis,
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
  /** Recreates the node with the image it runs: a restart, recorded as one. */
  readonly restart?: boolean | undefined;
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
  readonly target: Target;
  readonly container: string;
  /** The ID of the last update again answers with how that one ended. */
  readonly updateId?: string | undefined;
  /** The file `target` is from, for the command a person is shown. */
  readonly manifest?: string | undefined;
}

class UpdateRefused extends Schema.TaggedError<UpdateRefused>()("UpdateRefused", {
  detail: Schema.String,
  /** For a person to run on the host. `alloco` prints it on a line of its own. */
  command: Schema.String.pipe(Schema.optionalKey),
}) {
  override get message() {
    return this.detail;
  }
}

const refuseRun = (detail: string, command?: string) =>
  Effect.fail(UpdateRefused.make({ detail, ...(command === undefined ? {} : { command }) }));

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const encodeSettings = Schema.encodeEffect(UpdateRecord.LaunchSettingsJson);

type Marker = Omit<UpdateRecord.Marker, "format">;

interface Run {
  readonly dataDir: string;
  readonly binDir: string;
  readonly version: string;
  readonly deadlineSeconds: number;
  readonly settleSeconds: number;
  readonly timing: Timing;
  readonly settings: UpdateRecord.LaunchSettings;
  readonly base: string;
}

const runOf = Effect.fn("Updater.runOf")(function* (options: Options) {
  const path = yield* Path.Path;
  const dataDir = path.resolve(options.dataDir);
  const settings = yield* readSettings(path.join(dataDir, LAUNCH_FILE)).pipe(failedAs("settings"));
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
    base: baseUrlOf(settings),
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
    `container name ${run.settings.name} is taken by ${id}, which this update did not make. Look at it first with \`alloco node logs ${run.settings.name}\`, then stop it with \`alloco node stop ${run.settings.name}\`. If you need it, run \`alloco node rename ${run.settings.name} NAME\`, else \`alloco node remove ${run.settings.name}\`. Then run \`alloco update resume\``,
  );

const isMadeBy = (run: Run, { updateId }: Marker, role: UpdateRecord.Role) => {
  const ticket = UpdateRecord.ticketOf(updateId, role);
  // Another installation on this containerd may have been given the same update ID.
  const dataDir = run.settings.env["ALLOCO_DATA_DIR"];
  return ({ labels, env }: SelfContainer) =>
    labels[UPDATE_LABEL] === ticket && env["ALLOCO_DATA_DIR"] === dataDir;
};

/** Which releases may do this update. Says what to do instead. */
const refuseVersions = (
  { version, dataDir, container, manifest }: RunOptions,
  target: Target,
  node: string | undefined,
) => {
  if (node !== version) {
    const command = `${InstallSettings.hostCommandOf(dataDir)} update run --container ${container}${manifest === undefined ? "" : ` --manifest ${InstallSettings.shellQuote(manifest)}`}`;
    return refuseRun(
      `This node runs alloco ${node ?? "of an unknown version"}, and this updater is ${version}. Only the node's own alloco can update it, and nothing changed. Run this on the host:`,
      command,
    );
  }
  return (compareVersions(target.version, version) ?? 0) < 0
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
      `${dataDir}/${LAUNCH_FILE} is for container ${settings.name} with the data directory ${launchDir ?? "(none)"}, not for ${old.name}.`,
    );
  }
  const image = yield* containers.inspectImage(old.imageId);
  if (Option.isNone(image)) {
    return yield* refuseRun(
      `The image ${old.imageId} of the running node is gone, so an update could not go back to it. Pull ${old.image} or import it with \`ctr -n alloco images import\` first.`,
    );
  }
  yield* refuseVersions(options, options.target, image.value.labels[VERSION_LABEL]);
  return { old, image: image.value };
});

/** The image to start, here and as `target` says. */
const targetImage = Effect.fn("Updater.targetImage")(function* (target: Target) {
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
  for (const ref of [target.gatewayImage, target.builderImage]) {
    if (ref !== undefined) yield* releaseImage(ref);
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
  image: NodeImage,
) {
  const containers = yield* SelfContainers;
  const name = previousName(run);
  const left = yield* containers.inspect(name);
  if (Option.isSome(left)) {
    const { id, labels, env } = left.value;
    if (labels[UPDATE_LABEL] === undefined || env["ALLOCO_DATA_DIR"] !== run.dataDir) {
      return yield* refuseRun(
        `The container name ${name} is taken. Run \`alloco node rename ${name} NAME\` if you need it, else \`alloco node remove ${name}\`.`,
      );
    }
    yield* removeContainer(id, run.timing);
  }
  const logDir = (yield* Path.Path).dirname(logPath);
  const settings = { ...run.settings, env: ran, mounts, logDir };
  const spec = nodeSpec(settings, image, { updateId, role: "previous" });
  return yield* containers.create({ ...spec, name });
});

const begin = Effect.fn("Updater.begin")(function* (run: Run, options: RunOptions) {
  const { target } = options;
  const { old, image } = yield* nodeToReplace(run, options);
  const imageId = yield* targetImage(target);
  // A restart that changed the image would be an update nobody checked, recorded as a restart.
  if (target.restart === true && imageId !== image.id) {
    return yield* refuseRun(
      `${target.image} is ${imageId}, but a restart recreates the node with the image it runs (${image.id}). Update to change the image.`,
    );
  }
  const busy = yield* busyWith(run.dataDir);
  if (busy !== undefined) return yield* refuseRun(busy);
  const updateId = options.updateId ?? (yield* Ids.unprefixed());
  const digest = old.env["ALLOCO_IMAGE_DIGEST"];
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.ignore(fs.remove(failedLogOf(run.settings), { force: true }));
  const previousId = yield* makePrevious(run, updateId, old, { id: image.id, digest });
  return yield* mark(run, {
    release: run.version,
    updateId,
    kind: target.restart === true ? "restart" : "update",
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
      const launch = path.join(run.dataDir, LAUNCH_FILE);
      yield* OfflineStore.checkpoint(database);
      const copies = {
        database: yield* copyDurably(database, run.dataDir, UpdateRecord.DATABASE_COPY),
        settings: yield* copyDurably(launch, run.dataDir, UpdateRecord.SETTINGS_COPY),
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
    const spec = nodeSpec(run.settings, image, { updateId, role: "candidate" });
    const id = yield* containers.create(spec);
    yield* containers.start(id);
  },
  (starting, run) => persistently(run)(starting),
);

/**
 * Why the started container is not the one to keep. A start resets `restartCount`, so any other
 * count means a boot failed. That ends the new node, but the previous one gets another: its boot
 * also fails when the new one, started again by containerd, has the store at that moment.
 */
const fallen = (found: Option.Option<SelfContainer>, role: UpdateRecord.Role) => {
  if (Option.isNone(found)) return "its container is missing";
  const { running, restarting, restartCount } = found.value;
  if (role === "previous") return running || restarting ? undefined : "the container exited";
  if (restartCount > 0) return `the container restarted ${restartCount} time(s)`;
  return running && !restarting ? undefined : "the container exited";
};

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
      const containers = yield* SelfContainers;
      const found = yield* Effect.option(containers.inspect(run.settings.name));
      const gone = Option.isSome(found) ? fallen(found.value, role) : undefined;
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

const check = Effect.fn("Updater.check")(function* (run: Run, marker: Marker) {
  const { kind, to } = marker;
  const unready = yield* awaitReady(run, "candidate", run.settleSeconds, ({ version, buildId }) =>
    version === to.version && buildId === to.digest
      ? undefined
      : `the node answering runs ${version} (${buildId})`,
  );
  // It can fall and answer again between two looks, or exit right after the last one.
  const found = yield* atName(run);
  const failed = unready ?? fallen(found, "candidate");
  if (failed === undefined) return;
  const what = kind === "restart" ? "The restarted node" : to.version;
  return yield* refuse(
    "check",
    `${what} failed to start: ${failed}. Read its log: ${failedLogOf(run.settings)}`,
  );
});

/**
 * Sets the release's gateway and builder images in `launch.json` once its pre-update copy is
 * durable, so a rollback restores the previous images with the rest of the settings.
 */
const releaseSettings = Effect.fn("Updater.releaseSettings")(function* (run: Run, marker: Marker) {
  const settings = InstallSettings.withReleaseImages(run.settings, marker.to);
  const host = yield* Host;
  const text = yield* encodeSettings(settings);
  yield* host.writeFileAt(run.dataDir, LAUNCH_FILE, new TextEncoder().encode(`${text}\n`), {
    mode: PRIVATE_FILE,
  });
  return { ...run, settings };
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
  const last: UpdateRecord.UpdateRecord = {
    updateId,
    kind,
    stage: isNew ? "done" : "rolled_back",
    to: { version: to.version },
    failure,
    updatedAt: yield* Clock.currentTimeMillis,
    next: "none",
  };
  yield* Effect.gen(function* () {
    yield* host.removePath(run.dataDir, UpdateRecord.DATABASE_COPY);
    yield* UpdateRecord.writeLast(run.dataDir, last);
    if (isNew) {
      yield* removeContainer(marker.previousId, run.timing);
      if (kind === "update" && (yield* HostBinary.isPlaced(run.binDir))) {
        yield* HostBinary.place(run.binDir, marker.imageId);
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
  const kept = failedLogOf(run.settings);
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

/** Puts the copies back. Whoever could write the database is gone by then, and the lock is held. */
const restore = Effect.fn("Updater.restore")(function* (
  run: Run,
  copies: NonNullable<Marker["copies"]>,
) {
  const path = yield* Path.Path;
  yield* storeLock(run.dataDir);
  const database = path.join(run.dataDir, UpdateRecord.DATABASE_COPY);
  const settings = path.join(run.dataDir, UpdateRecord.SETTINGS_COPY);
  yield* verifyCopy(database, copies.database);
  yield* verifyCopy(settings, copies.settings);
  yield* dropSidecars(run.dataDir, DATABASE);
  yield* copyDurably(database, run.dataDir, DATABASE);
  yield* copyDurably(settings, run.dataDir, LAUNCH_FILE);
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
  const back = { ...run, base: baseUrlOf({ ...run.settings, env }) };
  const digest = marker.previousDigest;
  const failed = yield* awaitReady(back, "previous", 0, ({ version, buildId }) =>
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

/** From wherever the marker says the update is, to its end. */
const goOn = Effect.fn("Updater.goOn")(function* (run: Run, marker: Marker) {
  if (marker.boots === "previous") return yield* goBack(run, marker);
  if (yield* UpdateRecord.isAccepted(run.dataDir, marker)) return yield* end(run, marker);
  let current = marker;
  const failure = yield* Effect.gen(function* () {
    if (current.copies === null) current = yield* handOver(run, current);
    const settled = yield* releaseSettings(run, current).pipe(failedAs("settings"));
    yield* startCandidate(settled, current).pipe(failedAs("start"));
    return yield* check(settled, current);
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
  yield* updaterLock(current.dataDir);
  const found = yield* UpdateRecord.read(current.dataDir);
  if (Option.isSome(found)) {
    const last = found.value;
    if (last.next !== "none") {
      return yield* refuseRun(
        `The update to ${last.to.version} is not finished. Run \`alloco update resume\` first.`,
      );
    }
    if (options.updateId === last.updateId) return last;
  }
  const marker = yield* begin(current, options);
  return yield* goOn(current, marker);
}, Effect.scoped);

/** Ends the update that broke off: on to the new release, or `back` to the one before. */
export const resume = Effect.fn("Updater.resume")(function* (
  options: Options & { readonly back?: boolean | undefined },
) {
  const dataDir = (yield* Path.Path).resolve(options.dataDir);
  yield* updaterLock(dataDir);
  const found = yield* UpdateRecord.read(dataDir);
  if (Option.isNone(found) || found.value.next === "none") {
    return yield* refuseRun(`Nothing to resume: ${dataDir} has no update under way.`);
  }
  const { next, to } = found.value;
  if (next === "before") {
    return yield* refuseRun(
      `The update to ${to.version} is not finished, and only the alloco that began it can finish it. Nothing changed. Run this on the host:`,
      HostBinary.finishBefore(dataDir),
    );
  }
  if (options.back === true && next === "on") {
    return yield* refuseRun(
      `${to.version} was accepted, so nothing can go back. Finish the update with \`alloco update resume\`.`,
    );
  }
  const marker = yield* UpdateRecord.readMarker(dataDir);
  if (Option.isNone(marker)) {
    // A release before the marker ended this update, and stopped before it removed the copy.
    yield* UpdateRecord.writeLast(dataDir, found.value);
    const host = yield* Host;
    yield* host.removePath(dataDir, UpdateRecord.DATABASE_COPY);
    return { ...found.value, next: "none" as const };
  }
  const isBack = options.back === true || marker.value.boots === "previous";
  const failure = marker.value.failure ?? (isBack ? "Someone went back by hand." : null);
  // Written anew in any case: the run that wrote it may have ended before the disk confirmed it.
  const boots = isBack ? "previous" : "candidate";
  const run = yield* runOf(options);
  const again = yield* mark(run, { ...marker.value, boots, failure });
  return yield* goOn(run, again);
}, Effect.scoped);
