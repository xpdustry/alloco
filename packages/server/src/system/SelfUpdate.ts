/**
 * One-click updates and restarts from Node › System. The node checks its release feed, then starts the offline
 * updater (`alloco update run`, `UpdaterRun.ts`) from the image it runs itself, in a sibling container
 * (`alloco-updater`): the updater stops and replaces this very container, so it never runs in the
 * node process. The sibling mounts what the node mounts, taken from `launch.json`.
 *
 * A restart is the same swap to the image the node already runs (`alloco update run --restart`):
 * it never leans on the container's restart policy, which the operator may have changed, and it
 * rolls back like an update when the restarted node does not stay ready.
 */
import { FileMode, Ids, type System as Wire, VERSION } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import type { ImageFound, SelfSpec } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Forbidden } from "#access/AccessErrors.ts";
import { Authorizer, type ReadFailure, type RunFailure } from "#access/Authorizer.ts";
import { appendNodeHistory } from "#access/PeopleService.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { Conflict, type NotFound, type StoreFailure } from "#store/StoreErrors.ts";

import * as InstallSettings from "./InstallSettings.ts";
import * as Manifest from "./Manifest.ts";
import * as Releases from "./Releases.ts";
import { UpdaterUnavailable } from "./SystemErrors.ts";
import { LAUNCH_FILE } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export const UPDATER_NAME = "alloco-updater";
/** Marks the sibling this node started, carrying its update ID, so a leftover is ours to remove. */
export const UPDATER_LABEL = "alloco.updater";
export const MANIFEST_FILE = "update-manifest.json";
const VERSION_LABEL = "org.opencontainers.image.version";
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const MAX_LAUNCH_BYTES = 1024 * 1024;

export interface Options {
  /** Holds `launch.json` and `update.json`; unset when the node does not run from an install. */
  readonly dataDir?: string | undefined;
  /** The release feed; only ever this one, never a URL a request names. */
  readonly manifestUrl?: string | undefined;
  /** `ALLOCO_IMAGE_DIGEST`: tells a rebuilt release of the running version apart. */
  readonly imageDigest?: string | undefined;
}

type Failure = UpdaterUnavailable | StoreFailure;

/** What has not settled: an update, a restart, a record no one can read to tell, or a disk that does not give it. */
export type Settling = "update" | "restart" | "unreadable" | "disk";

/** How to recover a node whose data disk failed: its files may all be whole. */
export const DISK_FAILED =
  "The data disk cannot be read. Check the disk, then reboot the host. If an update was under way, run `alloco update resume`.";

/** How to recover a node whose `update.json` no longer reads. */
export const UNREADABLE_RECORD =
  "update.json is unreadable: run `alloco update status` on the host.";

interface Shape {
  readonly status: (
    principal: Principal,
  ) => Effect.Effect<Wire.SystemUpdateStatus, ReadFailure<Forbidden | NotFound>>;
  /** Fetches the release feed and remembers the latest release until the node restarts. */
  readonly check: (
    principal: Principal,
  ) => Effect.Effect<Wire.SystemUpdateStatus, ReadFailure<Forbidden | NotFound> | Failure>;
  /** Starts the updater beside the node and returns once it runs; the node stops soon after. */
  readonly start: (
    principal: Principal,
    input?: Wire.SystemUpdateStart,
  ) => Effect.Effect<Wire.SystemUpdateStarted, RunFailure | Conflict | OperationBusy | Failure>;
  /**
   * The update or restart that is not settled yet, while there is one. A rollback restores
   * the store as it was before it began, so whatever an admin changes meanwhile would vanish.
   * An unreadable record counts as one, `unreadable`.
   */
  readonly settling: Effect.Effect<Option.Option<Settling>>;
  /** Whether this node can restart itself, and why not; callers authorize the read. */
  readonly restartable: Effect.Effect<Wire.NodeRestart>;
  /** Starts the updater recreating the node with its current image, like `start` does an update. */
  readonly restart: (
    principal: Principal,
  ) => Effect.Effect<Wire.SystemRestartStarted, RunFailure | Conflict | OperationBusy | Failure>;
}

export class SelfUpdate extends Context.Service<SelfUpdate, Shape>()("alloco/system/SelfUpdate") {}

interface Checked extends Releases.Release {
  readonly checkedAt: number;
}

const decodeSettings = Schema.decodeUnknownEffect(UpdateRecord.LaunchSettingsJson);

/** What the updater does: an update to the release in its manifest, or a restart onto `target`. */
export type UpdaterTask =
  | { readonly kind: "update" }
  | {
      readonly kind: "restart";
      readonly target: {
        readonly image: string;
        readonly version: string;
        readonly digest: string;
      };
    };

/** The sibling container that runs `alloco update run` from `image`, built solely from `launch.json`. */
export const updaterSpec = (
  settings: UpdateRecord.LaunchSettings,
  image: SelfSpec["image"],
  updateId: string,
  task: UpdaterTask = { kind: "update" },
): SelfSpec | string => {
  const dataDir = settings.env["ALLOCO_DATA_DIR"];
  const socket = settings.env["ALLOCO_CONTAINERD_SOCKET"];
  if (dataDir === undefined) return "launch.json has no ALLOCO_DATA_DIR";
  if (socket === undefined) return "launch.json has no ALLOCO_CONTAINERD_SOCKET";
  const binDir = InstallSettings.binDirOf(dataDir);
  return {
    name: UPDATER_NAME,
    image,
    env: { ALLOCO_CONTAINERD_SOCKET: socket },
    mounts: [...settings.mounts, { source: binDir, target: binDir, readOnly: false }],
    logDir: settings.logDir,
    labels: { [UPDATER_LABEL]: updateId },
    restartPolicy: "no",
    cmd: [
      "alloco",
      "update",
      "run",
      ...(task.kind === "update"
        ? ["--manifest", `${dataDir}/${MANIFEST_FILE}`]
        : [
            "--restart",
            "--target-image",
            task.target.image,
            "--target-version",
            task.target.version,
            "--target-digest",
            task.target.digest,
          ]),
      "--data-dir",
      dataDir,
      "--container",
      settings.name,
      "--update-id",
      updateId,
    ],
  };
};

const hostCommandsOf = ({ env }: UpdateRecord.LaunchSettings): Wire.HostCommands | null => {
  const dataDir = env["ALLOCO_DATA_DIR"];
  if (dataDir === undefined) return null;
  const alloco = InstallSettings.hostCommandOf(dataDir);
  return {
    resume: `${alloco} update resume`,
    updaterLog: `${alloco} node logs ${UPDATER_NAME}`,
  };
};

const updateOnHost = ({ env, name }: UpdateRecord.LaunchSettings) => {
  const dataDir = env["ALLOCO_DATA_DIR"] ?? "";
  return `${InstallSettings.hostCommandOf(dataDir)} update run --container ${name} --manifest ${dataDir}/${MANIFEST_FILE}`;
};

type Verb = "update" | "restart";

const unmanaged = (verb: Verb) =>
  `This node was not installed with install.sh (no launch.json), so it cannot ${verb} itself.`;
const UNMANAGED = unmanaged("update");

const recordOf = (record: UpdateRecord.UpdateRecord): Wire.SystemUpdateRecord => ({
  updateId: record.updateId,
  kind: record.kind ?? "update",
  stage: record.stage,
  targetVersion: record.to.version,
  failure: record.failure,
  updatedAt: DateTime.makeUnsafe(record.updatedAt),
});

const UnfinishedOperation = Schema.Struct({ id: Ids.OperationId });
const decodeUnfinished = Schema.decodeUnknownEffect(Schema.Array(UnfinishedOperation));

const unfinishedOperations = ReadSql.use(
  (sql) => sql`SELECT id FROM operation WHERE finished_at IS NULL ORDER BY created_at, id`,
).pipe(Effect.flatMap(decodeUnfinished), Effect.orDie);

const make = Effect.fn("SelfUpdate.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const containers = yield* SelfContainers;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const logger = yield* Logger;
  const bus = yield* EventBus;
  const context = yield* Spans.services<HttpClient.HttpClient>();
  const checked = yield* Ref.make(Option.none<Checked>());
  const starting = yield* Lease.mutex(LockOrder.Locks.selfUpdate);
  const { dataDir } = options;
  const manifestUrl = options.manifestUrl ?? Releases.DEFAULT_MANIFEST_URL;
  const running = { version: VERSION, digest: options.imageDigest };
  const engineDown = (error: { readonly message: string }) =>
    UpdaterUnavailable.make({ detail: `containerd refused: ${error.message}`, cause: error });

  /** `launch.json`, or why this node cannot update or restart itself. */
  const launchFor = Effect.fn("SelfUpdate.launch")(function* (verb: Verb) {
    if (dataDir === undefined) return unmanaged(verb);
    const found = yield* host.readFile(dataDir, LAUNCH_FILE, { maxBytes: MAX_LAUNCH_BYTES }).pipe(
      Effect.map(Option.map((read) => new TextDecoder().decode(read.content))),
      Effect.orElseSucceed(() => Option.some("")),
    );
    if (Option.isNone(found)) return unmanaged(verb);
    const settings = yield* decodeSettings(found.value).pipe(Effect.option);
    if (Option.isNone(settings)) {
      return `launch.json is unreadable, so this node cannot ${verb} itself.`;
    }
    const missing = ["ALLOCO_DATA_DIR", "ALLOCO_CONTAINERD_SOCKET"].find(
      (name) => settings.value.env[name] === undefined,
    );
    if (missing !== undefined) {
      return `launch.json has no ${missing}, so this node cannot ${verb} itself.`;
    }
    return settings.value;
  });
  const launch = launchFor("update");

  const updater = containers.inspect(UPDATER_NAME).pipe(Effect.mapError(engineDown));

  const record = (dir: string) => Effect.provideService(UpdateRecord.read(dir), Host, host);

  const isSettled = (dir: string, last: UpdateRecord.UpdateRecord) =>
    Effect.provideService(UpdateRecord.isSettled(dir, last), Host, host);

  /** The last update or restart, unless it is settled. */
  const unfinished =
    dataDir === undefined
      ? Effect.succeedNone
      : Effect.gen(function* () {
          const last = yield* record(dataDir);
          if (Option.isNone(last)) return last;
          return (yield* isSettled(dataDir, last.value)) ? Option.none() : last;
        });

  const settling: Shape["settling"] = unfinished.pipe(
    Effect.map(Option.map((last): Settling => last.kind ?? "update")),
    Effect.catch((error) =>
      Effect.succeedSome<Settling>(error.isDiskError ? "disk" : "unreadable"),
    ),
  );

  const statusNow = Effect.gen(function* () {
    const settings = yield* launch;
    const read =
      dataDir === undefined
        ? Result.succeed(Option.none<UpdateRecord.UpdateRecord>())
        : yield* Effect.result(record(dataDir));
    const last = Result.getOrElse(read, () => Option.none());
    const reason = yield* Effect.gen(function* () {
      if (typeof settings === "string") return settings;
      if (Result.isFailure(read)) {
        return read.failure.isDiskError ? DISK_FAILED : UNREADABLE_RECORD;
      }
      const node = yield* containers.inspect(settings.name);
      if (Option.isNone(node) || !node.value.running) {
        return `Container ${settings.name} is not running, so the updater cannot replace it.`;
      }
      return null;
    }).pipe(Effect.catch((error) => Effect.succeed(`containerd is unreachable: ${error.message}`)));
    const sibling = yield* updater.pipe(Effect.orElseSucceed(Option.none));
    const siblingRunning = Option.exists(sibling, (found) => found.running);
    const unsettled =
      dataDir !== undefined && Option.isSome(last) && !(yield* isSettled(dataDir, last.value));
    const release = yield* Ref.get(checked);
    const status: Wire.SystemUpdateStatus = {
      version: VERSION,
      supported: reason === null,
      unsupportedReason: reason,
      inProgress: siblingRunning,
      needsRecovery: unsettled && !siblingRunning,
      record: Option.getOrNull(Option.map(last, recordOf)),
      available: Option.getOrNull(
        Option.map(release, (found) => ({
          version: found.manifest.version,
          allocoImage: found.manifest.images.alloco,
          gatewayImage: Manifest.imageOf(found.manifest.images.gateway) ?? null,
          builderImage: Manifest.imageOf(found.manifest.images.builder) ?? null,
          checkedAt: DateTime.makeUnsafe(found.checkedAt),
          upToDate: Releases.isUpToDate(found, running),
          hostCommand:
            typeof settings !== "string" && Manifest.isTooOld(found.manifest.updater, VERSION)
              ? updateOnHost(settings)
              : null,
        })),
      ),
      hostCommands: typeof settings === "string" ? null : hostCommandsOf(settings),
    };
    return status;
  });

  const readable = (principal: Principal) =>
    authorizer.read(principal, (viewer) => viewer.require("system.read", {}));

  const status: Shape["status"] = (principal) => Effect.andThen(readable(principal), statusNow);

  const writeManifest = Effect.fn("SelfUpdate.writeManifest")(function* (
    dir: string,
    release: Releases.Release,
  ) {
    const text = yield* Effect.orDie(Manifest.encode(release.manifest));
    yield* host
      .writeFileAt(dir, MANIFEST_FILE, new TextEncoder().encode(`${text}\n`), {
        mode: PRIVATE_FILE,
      })
      .pipe(
        Effect.mapError((error) =>
          UpdaterUnavailable.make({
            detail: "The release manifest could not be written for the updater.",
            cause: error,
          }),
        ),
      );
  });

  const check: Shape["check"] = Effect.fn("SelfUpdate.check")(function* (principal) {
    yield* readable(principal);
    const release = yield* Releases.fetchLatest(manifestUrl).pipe(Effect.provideContext(context));
    // What the command for the host reads.
    if (dataDir !== undefined && Manifest.isTooOld(release.manifest.updater, VERSION)) {
      yield* writeManifest(dataDir, release);
    }
    const checkedAt = yield* Clock.currentTimeMillis;
    yield* Ref.set(checked, Option.some({ ...release, checkedAt }));
    return yield* statusNow;
  });

  const conflict =
    (code: "update_in_progress" | "update_unavailable" | "update_unsupported") =>
    (detail: string) =>
      Conflict.make({ code, detail });

  /** The release's image on this node, pulled if missing, refused unless it is what it claims. */
  const releaseImage = Effect.fn("SelfUpdate.releaseImage")(function* (release: Releases.Release) {
    const ref = release.manifest.images.alloco;
    const here = yield* containers.inspectImage(ref).pipe(Effect.mapError(engineDown));
    const image: ImageFound = Option.isSome(here)
      ? here.value
      : yield* containers.pullImage(ref).pipe(
          Effect.andThen(containers.inspectImage(ref)),
          Effect.mapError((error) =>
            UpdaterUnavailable.make({
              detail: `${ref} could not be pulled: ${error.message}`,
              cause: error,
            }),
          ),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(UpdaterUnavailable.make({ detail: `${ref} is missing once pulled` })),
              onSome: Effect.succeed,
            }),
          ),
        );
    const pinned =
      image.id === release.digest ||
      image.repoDigests.some((digest) => digest.endsWith(`@${release.digest}`));
    if (!pinned) {
      return yield* conflict("update_unavailable")(`${ref} on this node is not ${release.digest}`);
    }
    const labelled = image.labels[VERSION_LABEL];
    if (labelled !== release.manifest.version) {
      return yield* conflict("update_unavailable")(
        `${ref} labels itself ${labelled ?? "with no version"}, not ${release.manifest.version} as the manifest says`,
      );
    }
    return image;
  });

  /** Refuses while an updater still runs: it may not have read its manifest yet. */
  const refuseRunning = Effect.gen(function* () {
    const found = yield* updater;
    if (Option.exists(found, (sibling) => sibling.running)) {
      return yield* conflict("update_in_progress")(
        `The updater (container ${UPDATER_NAME}) is already running.`,
      );
    }
    const last = yield* unfinished.pipe(
      Effect.mapError((error) => UpdaterUnavailable.make({ detail: error.message })),
    );
    if (Option.isSome(last)) {
      return yield* conflict("update_in_progress")(
        "An earlier update was interrupted before it finished. Run `alloco update resume` on the host to finish it.",
      );
    }
  });

  /** Removes the exited sibling an earlier update left behind (its log with it), never one not ours. */
  const dropLeftover = Effect.gen(function* () {
    const found = yield* updater;
    if (Option.isNone(found)) return;
    if (found.value.labels[UPDATER_LABEL] === undefined) {
      return yield* Conflict.make({
        code: "name_taken",
        detail: `A container named ${UPDATER_NAME} exists that alloco did not start. Remove it (alloco node remove ${UPDATER_NAME}) and try again.`,
      });
    }
    yield* containers.remove(found.value.id).pipe(Effect.mapError(engineDown));
  });

  /** Refuses while the node is busy: the updater stops it, and would wait on them anyway. */
  const refuseBusy = Effect.gen(function* () {
    const busy = yield* readDb.read(unfinishedOperations);
    if (busy.length > 0) {
      return yield* OperationBusy.make({
        locks: ["node"],
        operations: busy.map((operation) => operation.id),
      });
    }
  });

  const prepareUpdater = Effect.fn("SelfUpdate.prepareUpdater")(function* (
    dir: string,
    settings: UpdateRecord.LaunchSettings,
    release: Releases.Release,
  ) {
    yield* refuseRunning;
    yield* refuseBusy;
    yield* releaseImage(release);
    // The node's own alloco updates it: no release reads an update record of a later one.
    const { id: ownImage } = yield* runningImage(settings);
    const updateId = yield* Ids.unprefixed();
    const spec = updaterSpec(settings, ownImage, updateId);
    if (typeof spec === "string") return yield* conflict("update_unsupported")(spec);
    yield* dropLeftover;
    yield* writeManifest(dir, release);
    const containerId = yield* containers.create(spec).pipe(Effect.mapError(engineDown));
    const started: Wire.SystemUpdateStarted = {
      updateId,
      targetVersion: release.manifest.version,
      containerId,
    };
    return { containerId, started };
  });

  /**
   * Starts the updater, which stops this node soon after. When containerd's answer is lost it may
   * run all the same: only its container and its record tell. Its container stays, with its log,
   * until the next update.
   */
  const launchUpdater = Effect.fn("SelfUpdate.launchUpdater")(function* (
    dir: string,
    containerId: ContainerId,
    updateId: string,
  ) {
    const refused = yield* Effect.flip(containers.start(containerId)).pipe(Effect.option);
    if (Option.isNone(refused)) return;
    const { message } = refused.value;
    const [found, last] = yield* Effect.all(
      [Effect.option(containers.inspect(containerId)), Effect.option(record(dir))],
      { concurrency: "unbounded" },
    );
    if (Option.exists(Option.flatten(found), ({ running }) => running)) return;
    const begun = Option.filter(Option.flatten(last), (update) => update.updateId === updateId);
    if (Option.exists(begun, ({ stage }) => UpdateRecord.isFinal(stage))) return;
    const isKnown = Option.isSome(found) && Option.isSome(last) && Option.isNone(begun);
    return yield* UpdaterUnavailable.make({
      detail: isKnown
        ? `The updater does not run: ${message}. Its log: \`alloco node logs ${UPDATER_NAME}\``
        : `The updater may have begun and stopped: ${message}. Run \`alloco update status\` on the host.`,
      cause: refused.value,
    });
  });

  const start: Shape["start"] = Effect.fn("SelfUpdate.start")(function* (principal, input) {
    return yield* starting.use(() =>
      Effect.gen(function* () {
        const proof = yield* authorizer.authorize(principal, "system.update", {});
        const settings = yield* launch;
        if (typeof settings === "string" || dataDir === undefined) {
          return yield* conflict("update_unsupported")(
            typeof settings === "string" ? settings : UNMANAGED,
          );
        }
        const release = yield* Ref.get(checked);
        if (Option.isNone(release)) {
          return yield* conflict("update_unavailable")("Check for updates first.");
        }
        if (
          input?.allocoImage !== undefined &&
          input.allocoImage !== release.value.manifest.images.alloco
        ) {
          return yield* conflict("update_unavailable")(
            `The checked release changed to ${release.value.manifest.version}; review it and confirm again.`,
          );
        }
        if (Releases.isUpToDate(release.value, running)) {
          return yield* conflict("update_unavailable")(
            `This node already runs ${VERSION}, the latest release.`,
          );
        }
        if (Manifest.isTooOld(release.value.manifest.updater, VERSION)) {
          return yield* conflict("update_unavailable")(
            `Alloco ${VERSION} cannot update itself to ${release.value.manifest.version}. Run on the host:\n\n  ${updateOnHost(settings)}`,
          );
        }
        const { containerId, started } = yield* prepareUpdater(dataDir, settings, release.value);
        // Commit actor history before starting the sibling so a SQLite failure never leaves an unrecorded node restart.
        yield* authorizer
          .record(
            proof,
            Effect.fn("SelfUpdate.recordStart")(function* (recorded) {
              const appended = yield* appendNodeHistory({
                actor: recorded.actor,
                verb: "system.update.started",
                detail: {
                  updateId: started.updateId,
                  version: started.targetVersion,
                  containerId: started.containerId,
                },
                at: yield* Clock.currentTimeMillis,
              });
              return { result: started, events: [appended] };
            }),
          )
          .pipe(Effect.tapError(() => Effect.ignore(containers.remove(containerId))));
        yield* launchUpdater(dataDir, containerId, started.updateId);
        yield* logger.emit("update.launched", {
          updateId: started.updateId,
          version: started.targetVersion,
          containerId,
        });
        // Every panel open now says the node is updating, not down, once it stops.
        yield* bus.announceUpdating({ type: "node.updating", data: { kind: "update" } });
        return started;
      }),
    );
  });

  /**
   * The image the node container runs, as the updater pins it: by the digest it was installed by
   * when the image still carries it, else by its ID.
   */
  const runningImage = Effect.fn("SelfUpdate.runningImage")(function* (
    settings: UpdateRecord.LaunchSettings,
  ) {
    const node = yield* containers.inspect(settings.name).pipe(Effect.mapError(engineDown));
    if (Option.isNone(node) || !node.value.running) {
      return yield* conflict("update_unsupported")(
        `Container ${settings.name} is not running, so the updater cannot replace it.`,
      );
    }
    const image = yield* containers.inspectImage(node.value.imageId).pipe(
      Effect.mapError(engineDown),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              UpdaterUnavailable.make({
                detail: `The image ${node.value.imageId} the node runs is gone from containerd.`,
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );
    const claimed = node.value.env["ALLOCO_IMAGE_DIGEST"] ?? running.digest;
    const pinned =
      claimed !== undefined &&
      (image.id === claimed || image.repoDigests.some((ref) => ref.endsWith(`@${claimed}`)));
    return { id: image.id, digest: pinned ? claimed : image.id };
  });

  const restartable: Shape["restartable"] = Effect.gen(function* () {
    const settings = yield* launchFor("restart");
    return typeof settings === "string"
      ? { supported: false, unsupportedReason: settings }
      : { supported: true, unsupportedReason: null };
  });

  const restart: Shape["restart"] = Effect.fn("SelfUpdate.restart")(function* (principal) {
    return yield* starting.use(() =>
      Effect.gen(function* () {
        const proof = yield* authorizer.authorize(principal, "system.update", {});
        const settings = yield* launchFor("restart");
        if (typeof settings === "string" || dataDir === undefined) {
          return yield* conflict("update_unsupported")(
            typeof settings === "string" ? settings : unmanaged("restart"),
          );
        }
        yield* refuseRunning;
        yield* refuseBusy;
        const image = yield* runningImage(settings);
        const restartId = yield* Ids.unprefixed();
        const spec = updaterSpec(settings, image.id, restartId, {
          kind: "restart",
          target: { image: image.id, version: VERSION, digest: image.digest },
        });
        if (typeof spec === "string") return yield* conflict("update_unsupported")(spec);
        yield* dropLeftover;
        const containerId = yield* containers.create(spec).pipe(Effect.mapError(engineDown));
        const started: Wire.SystemRestartStarted = { restartId, containerId };
        // Commit actor history before starting the sibling so a SQLite failure never leaves an unrecorded node restart.
        yield* authorizer
          .record(
            proof,
            Effect.fn("SelfUpdate.recordRestart")(function* (recorded) {
              const appended = yield* appendNodeHistory({
                actor: recorded.actor,
                verb: "system.restart.started",
                detail: { restartId, containerId },
                at: yield* Clock.currentTimeMillis,
              });
              return { result: started, events: [appended] };
            }),
          )
          .pipe(Effect.tapError(() => Effect.ignore(containers.remove(containerId))));
        yield* launchUpdater(dataDir, containerId, restartId);
        yield* logger.emit("restart.launched", { restartId, containerId });
        yield* bus.announceUpdating({ type: "node.updating", data: { kind: "restart" } });
        return started;
      }),
    );
  });

  return SelfUpdate.of({ status, check, start, settling, restartable, restart });
});

/**
 * Needs `SelfContainers` for the node's own containerd and an `HttpClient` that reaches the release
 * feed (the public internet), each provided explicitly where the node is assembled.
 */
export const layer = (options: Options = {}) => Layer.effect(SelfUpdate, make(options));
