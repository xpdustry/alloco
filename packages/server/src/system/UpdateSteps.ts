/**
 * The steps of an update of the node container: what is done to the node's containers, the store,
 * the settings and the host's `alloco`. Each can be done again after it broke off. None of them
 * writes `update.json`: whoever runs the update records how far it got.
 */
import * as NodeUtil from "node:util";

import { FileMode, Ids } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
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
import * as Manifest from "./Manifest.ts";
import { compareVersions } from "./ReleaseVersion.ts";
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
  verifyCopy,
} from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import { Updater } from "./UpdaterMachine.ts";

/** What an image of alloco names its release in. */
const VERSION_LABEL = "org.opencontainers.image.version";

export interface Target {
  readonly image: string;
  readonly version: string;
  readonly digest: string;
  readonly gatewayImage?: string | undefined;
  readonly builderImage?: string | undefined;
  /** Recreates the node with the image it runs: a restart, recorded as one. */
  readonly restart?: boolean | undefined;
  /** Which updaters may put this release on a node, as its manifest says. */
  readonly updater?: Manifest.Manifest["updater"];
}

export interface RunOptions {
  readonly dataDir: string;
  /** The version of the alloco that runs the update: it only replaces a node of its own. */
  readonly version: string;
  /** The manifest `target` came from, for the command a person is shown. */
  readonly manifest?: string | undefined;
  /**
   * The format of the update records of the node's own alloco, when that one left the update to
   * this one: after a rollback it has to read what this one wrote.
   */
  readonly fromFormat?: number | undefined;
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

export class UpdateRefused extends Schema.TaggedError<UpdateRefused>()("UpdateRefused", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** What happened, what to do, and the command for it on a line of its own. */
const refused = (what: string, todo: string, command?: string) =>
  UpdateRefused.make({
    detail: `${what}. ${todo}${command === undefined ? "" : `\n\n  ${command}`}`,
  });

const DEFAULT_POLL = Duration.seconds(1);
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const encodeSettings = Schema.encodeEffect(UpdateRecord.LaunchSettingsJson);
const DEFAULT_DEADLINE_SECONDS = 60;
const DEFAULT_STOP_SECONDS = 30;

type Record = UpdateRecord.UpdateRecord;

/** What the steps read of an update, wherever it is recorded. */
export type Update = Pick<
  Record,
  "updateId" | "kind" | "from" | "to" | "imageId" | "settingsFile" | "backup"
>;

export interface Run {
  readonly dataDir: string;
  readonly binDir: string;
  readonly deadlineSeconds: number;
  readonly settleSeconds: number;
  readonly timing: Timing;
  readonly settings: UpdateRecord.LaunchSettings;
  readonly base: string;
}

const busyWith = Effect.fn("UpdateSteps.busyWith")(function* (dataDir: string) {
  const path = yield* Path.Path;
  const unfinished = yield* OfflineStore.unfinishedOperations(path.join(dataDir, DATABASE));
  if (unfinished.length === 0) return undefined;
  const named = unfinished.map(
    (operation) => `${operation.id} (${operation.kind}, ${operation.state})`,
  );
  return `${unfinished.length} unfinished operation(s): ${named.join(", ")}. Wait for them to finish or abandon them first.`;
});

export const updaterLock = (dataDir: string) =>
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
const pinnedImage = Effect.fn("UpdateSteps.pinnedImage")(function* (image: string, id: ImageId) {
  const containers = yield* SelfContainers;
  const here = yield* containers.inspectImage(id);
  if (Option.isNone(here)) {
    return yield* UpdateRefused.make({
      detail: `The image ${id} of the running node is gone, so a rollback could not start it again. Pull ${image} or import it with \`ctr -n alloco images import\` first.`,
    });
  }
  const { repoDigests, labels } = here.value;
  if (image.includes("@sha256:")) return { image, labels };
  const isSameRepository = (ref: string) => image.startsWith(`${ref.slice(0, ref.indexOf("@"))}:`);
  const digest = repoDigests.find(isSameRepository) ?? repoDigests[0];
  return { image: digest ?? image, labels };
});

/** Pulls a release's gateway or builder image before the old node stops, so the candidate finds it. */
const releaseImage = Effect.fn("UpdateSteps.releaseImage")(function* (ref: string) {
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

const commandOf = (options: RunOptions, binary: string, flags = "") =>
  `${InstallSettings.binDirOf(options.dataDir)}/${binary} update run --container ${options.container}${options.manifest === undefined ? "" : ` --manifest ${InstallSettings.shellQuote(options.manifest)}`}${flags}`;

/**
 * Only the alloco of the node replaces it, so that no release ever reads an update record of a
 * later one. The one exception is the alloco of a release that the node's own left the update to.
 */
const checkVersions = (options: RunOptions, target: Target, node: string | undefined) => {
  const own = options.version;
  if (node === undefined) {
    return refused(
      "The node does not say which release it runs",
      "Its image has no version label. Install a published release first.",
    );
  }
  const isLeftToThis =
    options.fromFormat === Updater.version &&
    target.version === own &&
    Manifest.isTooOld(target.updater, node);
  if (node !== own && !isLeftToThis) {
    return refused(
      `This node runs alloco ${node}, and this updater is ${own}`,
      "Only the node's own alloco updates it. Nothing changed. Run on the host:",
      commandOf(options, "alloco"),
    );
  }
  return (compareVersions(target.version, node) ?? 0) < 0
    ? refused(
        `${target.version} is older than ${node}, which this node runs`,
        "An update never goes to an older release. Nothing changed.",
      )
    : Effect.void;
};

/** The image of `target`, which must be here and be what `target` says. */
const targetImage = Effect.fn("UpdateSteps.targetImage")(function* (target: Target) {
  const containers = yield* SelfContainers;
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
  return image.value;
});

/**
 * Leaves the update to the `alloco` of `target` when that release does not trust the updater of
 * this one. It comes first, and does as little as it can: it has to work when this updater does not.
 */
export const leaveToTarget = Effect.fn("UpdateSteps.leaveToTarget")(function* (
  options: RunOptions,
  target: Target,
) {
  const { updater } = target;
  if (updater === undefined || !Manifest.isTooOld(updater, options.version)) return;
  const what = `alloco ${options.version} cannot update this node to ${target.version}`;
  if (updater.format !== Updater.version) {
    return yield* refused(
      what,
      `Update to ${updater.oldest} first: ${target.version} keeps update records that this node could not read after a rollback. Get its manifest, then run \`alloco update run\` with it.`,
      `curl -fsSL https://github.com/xpdustry/alloco/releases/download/v${updater.oldest}/manifest.json -o ${options.dataDir}/manifest.json`,
    );
  }
  yield* releaseImage(target.image);
  const image = yield* targetImage(target);
  const binDir = InstallSettings.binDirOf(options.dataDir);
  const name = HostBinary.nameOf(target.version);
  yield* HostBinary.place(binDir, image.id, name);
  return yield* refused(
    what,
    `The alloco of ${target.version} does it instead. Nothing changed. Run on the host:`,
    commandOf(options, name, ` --from-format ${Updater.version}`),
  );
});

/**
 * Leaves an update that broke off to the alloco that began it: another updater may be what that
 * release does not trust. An accepted one a later alloco may finish, as the host has it by then.
 */
export const checkWriter = Effect.fn("UpdateSteps.checkWriter")(function* (
  options: RunOptions,
  writer: string | undefined,
  accepted: boolean,
) {
  if (writer === undefined || writer === options.version) return;
  if (accepted && (compareVersions(options.version, writer) ?? 0) > 0) return;
  const binDir = InstallSettings.binDirOf(options.dataDir);
  const other = HostBinary.nameOf(writer);
  const binary = (yield* HostBinary.isPlaced(binDir, other)) ? other : "alloco";
  return yield* refused(
    `alloco ${writer} began this update, and this alloco is ${options.version}`,
    "Only the one that began it finishes it. Nothing changed. Run on the host:",
    `${binDir}/${binary} update resume --data-dir ${options.dataDir}`,
  );
});

/** The running node, once it is known to be this installation's and possible to roll back to. */
const nodeToReplace = Effect.fn("UpdateSteps.nodeToReplace")(function* (
  options: RunOptions,
  target: Target,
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
  const { image, labels } = yield* pinnedImage(old.value.image, imageId.value);
  yield* checkVersions(options, target, labels[VERSION_LABEL]);
  return { old: old.value, imageId: imageId.value, image };
});

export const begin = Effect.fn("UpdateSteps.begin")(function* (
  options: RunOptions,
  target: Target,
  settings: UpdateRecord.LaunchSettings,
) {
  yield* releaseImage(target.image);
  const image = yield* targetImage(target);
  const {
    old,
    imageId: oldImage,
    image: fromImage,
  } = yield* nodeToReplace(options, target, settings);
  // Before anything is recorded or stopped: a restart that changed the image would be an update
  // nobody checked, recorded as a restart.
  if (target.restart === true && image.id !== oldImage) {
    return yield* UpdateRefused.make({
      detail: `${target.image} is ${image.id}, but a restart recreates the node with the image it runs (${oldImage}). Update to change the image.`,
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
    imageId: image.id,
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

const atName = Effect.fn("UpdateSteps.atName")(function* (run: Run) {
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

const isMadeBy = (run: Run, record: Update, role: UpdateRecord.Role) => {
  const ticket = UpdateRecord.ticketOf(record.updateId, role);
  // Another installation on this containerd may have been given the same update ID.
  const dataDir = run.settings.env["ALLOCO_DATA_DIR"];
  return ({ labels, env }: SelfContainer) =>
    labels[UPDATE_LABEL] === ticket && env["ALLOCO_DATA_DIR"] === dataDir;
};

/** Removes the candidate, whose log stays for whoever wants to know why it failed. */
const removeCandidate = Effect.fn("UpdateSteps.removeCandidate")(function* (
  run: Run,
  record: Update,
) {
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

/**
 * Removes the old node, then copies the store, the settings and the host's `alloco`. `recorded`
 * gets the digests of the copies while the store is still held.
 */
export const handOver = Effect.fn("UpdateSteps.handOver")(function* (run: Run, record: Update) {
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
      return {
        database: yield* copyDurably(database, run.dataDir, UpdateRecord.DATABASE_COPY),
        settings: yield* copyDurably(record.settingsFile, run.dataDir, UpdateRecord.SETTINGS_COPY),
      };
    }),
  );
});

/**
 * Starts the container for `role`, creating it if absent. Refuses without touching any other
 * container that holds `settings.name`. When a call breaks it looks again, so a container that was
 * created after all is found and not made twice.
 */
const ensureNode = Effect.fn("UpdateSteps.ensureNode")(
  function* (run: Run, record: Update, role: UpdateRecord.Role, image: NodeImage) {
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

/**
 * Why the started container will not get ready. A start resets `restartCount`, so any nonzero count
 * means a boot failed. That ends a candidate, but the previous node gets another: its boot also
 * fails when the candidate, started again by containerd, has the store at that moment.
 */
export const inspected = Effect.fn("UpdateSteps.inspected")(function* (
  run: Run,
  role: UpdateRecord.Role,
) {
  const containers = yield* SelfContainers;
  const found = yield* containers
    .inspect(run.settings.name)
    .pipe(Effect.orElseSucceed(() => undefined));
  // The engine did not say: nothing is known of the container.
  if (found === undefined) return { known: false } as const;
  if (Option.isNone(found)) return { known: true, gone: "the new container is missing" } as const;
  const { running, restarting, restartCount } = found.value;
  if (restartCount > 0 && role === "candidate") {
    const gone = `the container restarted ${restartCount} time(s) during startup`;
    return { known: true, gone } as const;
  }
  const gone = running || restarting ? undefined : "the container exited during startup";
  return { known: true, gone } as const;
});

/** Why the node that answers is not the new version, if it is not. */
export const notCandidate =
  (record: Update) =>
  ({ version, buildId }: ReadyAnswer) =>
    version === record.to.version && buildId === record.to.digest
      ? undefined
      : `the node answering runs ${version} (${buildId})`;

/** Why the node that answers is not the previous build, if it is not. */
export const notPrevious = (record: Update) => {
  const { digest } = record.from;
  return ({ version, buildId }: ReadyAnswer) =>
    digest === null || buildId === digest
      ? undefined
      : `the node answering runs ${version} (${buildId}), not the previous build`;
};

/**
 * Asks the node once whether it is ready. `missing` is why it is not, `at` when it said so, and
 * `answered` whether it said anything.
 */
export const probe = Effect.fn("UpdateSteps.probe")(function* (
  run: Run,
  within: number,
  wrong: (answer: ReadyAnswer) => string | undefined,
) {
  const answer = yield* probeReady(run.base, Duration.millis(within));
  const at = yield* monotonicMillis;
  const missing = Option.match(answer, {
    onNone: () => "it does not answer",
    onSome: (found) => wrong(found) ?? (found.ready ? undefined : lacking(found)),
  });
  return { at, missing, answered: Option.isSome(answer) };
});

/**
 * A candidate can crash and answer again between two polls, or exit right after the last one: only
 * its container shows either. So the candidate must be seen running before the update is done.
 */
export const restarted = Effect.fn("UpdateSteps.restarted")(function* (run: Run, record: Update) {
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

/** What is recorded when the new version did not get ready, or did not stay so. */
export const startFailure = (run: Run, record: Update, failed: string) => {
  const what = record.kind === "restart" ? "The restarted node" : record.to.version;
  return `${what} failed to start: ${failed}. Read its log: ${failedLogOf(run.settings, record.updateId)}`;
};

/** What a person has to do when the previous release does not get ready. */
export const previousFailure = (run: Run, failed: string) =>
  `The previous release is not ready: ${failed}. Run \`alloco node logs ${run.settings.name}\`, then \`alloco update resume\``;

const dropDatabaseCopy = Effect.fn("UpdateSteps.dropDatabaseCopy")(function* (run: Run) {
  const host = yield* Host;
  yield* host.removePath(run.dataDir, UpdateRecord.DATABASE_COPY);
  yield* dropSidecars(run.dataDir, UpdateRecord.DATABASE_COPY);
});

/** Someone on the host may have changed the policy during the update. */
const restartAlways = Effect.fn("UpdateSteps.restartAlways")(function* (run: Run) {
  const containers = yield* SelfContainers;
  const node = yield* atName(run);
  if (Option.isNone(node) || node.value.restartPolicy === "always") return;
  yield* containers.setRestartPolicy(node.value.id, "always").pipe(persistently(run));
});

/** The node restarts by itself again, and the `alloco` that ran in place of the node's goes. Neither fails. */
export const keep = Effect.fn("UpdateSteps.keep")(function* (run: Run) {
  yield* restartAlways(run).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        `Container ${run.settings.name} may not restart automatically: ${error.message}. Run \`alloco node start ${run.settings.name}\``,
      ),
    ),
  );
  yield* HostBinary.dropOthers(run.binDir).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`An alloco of another release stays in ${run.binDir}: ${error.message}`),
    ),
  );
});

/**
 * Gives the host the `alloco` of the new version. Only once that is accepted: until then an update
 * that broke off is resumed by the alloco that began it.
 */
export const placeBinary = Effect.fn("UpdateSteps.placeBinary")(function* (
  run: Run,
  record: Update,
) {
  if (record.kind === "restart" || !(yield* HostBinary.isPlaced(run.binDir))) return;
  yield* HostBinary.place(run.binDir, record.imageId);
});

/** Only called once the update is recorded as done: that the copy is gone tells the node so. */
export const dropCopy = Effect.fn("UpdateSteps.dropCopy")(function* (run: Run, record: Update) {
  yield* dropDatabaseCopy(run).pipe(
    Effect.catch((error) =>
      undecided(
        "done",
        `${record.to.version} runs, but the node takes no changes until ${run.dataDir}/${UpdateRecord.DATABASE_COPY} is removed, which failed: ${error.message}. ${UpdateRecord.DISK_ADVICE}`,
      ),
    ),
  );
});

/**
 * Sets the release's gateway and builder images in `launch.json` once its pre-update copy is
 * durable, so a rollback restores the previous images with the rest of the settings.
 */
const releaseSettings = Effect.fn("UpdateSteps.releaseSettings")(function* (
  run: Run,
  record: Update,
) {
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

/** Starts the new version with the settings of its release. Gives the run with those settings. */
export const startCandidate = Effect.fn("UpdateSteps.startCandidate")(function* (
  before: Run,
  record: Update,
) {
  const run = yield* releaseSettings(before, record).pipe(failedAs("settings"));
  yield* ensureNode(run, record, "candidate", {
    id: record.imageId,
    digest: record.to.digest,
  }).pipe(failedAs("start"));
  return run;
});

const previousImage = Effect.fn("UpdateSteps.previousImage")(function* (run: Run, record: Update) {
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

/** Starts the previous node with the settings on disk. Gives the run with those settings. */
export const startPrevious = Effect.fn("UpdateSteps.startPrevious")(function* (
  run: Run,
  record: Update,
) {
  const settings = yield* readSettings(record.settingsFile);
  const revived: Run = { ...run, settings, base: baseUrlOf(settings) };
  const image = yield* previousImage(run, record);
  yield* ensureNode(revived, record, "previous", image);
  return revived;
});

/** Removes the new version and the old node, then puts the copies back, which it checks first. */
export const restoreStore = Effect.fn("UpdateSteps.restoreStore")(function* (
  run: Run,
  record: Update,
) {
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
});

export const runOf = Effect.fn("UpdateSteps.runOf")(function* (
  options: RunOptions,
  settingsFile: string,
  record?: Pick<Record, "backup" | "deadlineSeconds">,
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
export const refuseElsewhere = Effect.fn("UpdateSteps.refuseElsewhere")(function* (
  dataDir: string,
  record: Pick<Record, "updateId" | "settingsFile">,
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
