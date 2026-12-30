/**
 * One-click updates and restarts from Node › System. The node checks its release feed, then starts the offline
 * updater (`alloco update node`, `Updater.ts`) from the image it runs itself in a sibling container
 * (`alloco-updater`): the updater stops and replaces this very container, so it never runs in the
 * node process. The sibling mounts what the node mounts, taken from `launch.json`.
 *
 * A restart is the same swap to the image the node already runs (`alloco node restart`):
 * it never leans on the container's restart policy, which the operator may have changed, and it
 * rolls back like an update when the restarted node does not stay ready.
 */
import { Ids, type System as Wire, VERSION } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import { nodeIdentityChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { ImageId, type SelfContainer, type SelfSpec } from "@alloco/runtime/engine/SelfObjects.ts";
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

import { Authorizer } from "#access/Authorizer.ts";
import { appendNodeHistory } from "#access/People.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { PRIVATE_FILE } from "#store/Preflight.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { Conflict } from "#store/StoreErrors.ts";

import * as InstallSettings from "./InstallSettings.ts";
import * as Launch from "./Launch.ts";
import * as Releases from "./Releases.ts";
import { UpdaterUnavailable } from "./SystemErrors.ts";
import * as Updater from "./Updater.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export const UPDATER_NAME = "alloco-updater";
/** Marks the sibling this node started, carrying its update ID, so a leftover is ours to remove. */
export const UPDATER_LABEL = "alloco.updater";
export const MANIFEST_FILE = "update-manifest.json";

export interface Options {
  readonly dataDir?: string | undefined;
  /** The release feed; only ever this one, never a URL a request names. */
  readonly manifestUrl?: string | undefined;
  /** `ALLOCO_IMAGE_DIGEST`: tells a rebuilt release of the running version apart. */
  readonly imageDigest?: string | undefined;
}

/** What has not settled: an update, a restart, a record no one can read to tell, or a disk that does not give it. */
export type Settling = "update" | "restart" | "unreadable" | "disk";

/** How to recover a node whose data disk failed: its files may all be whole. */
export const DISK_FAILED =
  "The data disk cannot be read. Check the disk, then reboot the host. If an update was under way, run `alloco update resume`.";

export const UNREADABLE_RECORD =
  "The update record cannot be read. Run `alloco update status` on the host.";

interface Checked extends Releases.Release {
  readonly checkedAt: number;
}

const decodeImageId = Schema.decodeEffect(ImageId);

type Kind = UpdateRecord.Marker["kind"];

/** How the node is started, with what an updater cannot do without. */
interface Known {
  readonly settings: Launch.Settings;
  readonly dataDir: string;
  readonly socket: string;
}

/** The sibling container that runs `alloco update node` from `image`, built solely from `launch.json`. */
const updaterSpec = (
  { settings, dataDir, socket }: Known,
  image: SelfSpec["image"],
  updateId: string,
  kind: Kind,
): SelfSpec => {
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
      ...(kind === "update"
        ? ["update", "node", "--manifest", `${dataDir}/${MANIFEST_FILE}`, "--container"]
        : ["node", "restart"]),
      settings.name,
      "--data-dir",
      dataDir,
      "--update-id",
      updateId,
    ],
  };
};

const hostCommandsOf = (dataDir: string): Wire.HostCommands => {
  const alloco = InstallSettings.hostCommandOf(dataDir);
  return {
    resume: `${alloco} update resume`,
    updaterLog: `${alloco} node logs ${UPDATER_NAME}`,
  };
};

const UNMANAGED =
  "This node was not installed with install.sh (no launch.json), so it cannot update or restart itself.";

const recordOf = (record: UpdateRecord.UpdateRecord): Wire.SystemUpdateRecord => ({
  updateId: record.updateId,
  kind: record.kind,
  stage: record.stage,
  targetVersion: record.to.version,
  failure: record.failure,
  updatedAt: DateTime.makeUnsafe(record.updatedAt),
});

const isRunning = ({ running }: SelfContainer) => running;

const notRunning = ({ settings }: Known) =>
  `Container ${settings.name} is not running, so the updater cannot replace it.`;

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
  const commits = yield* CommitCoordinator;
  const checked = yield* Ref.make<{
    readonly release: Option.Option<Checked>;
    readonly availableVersion: string | null;
  }>({ release: Option.none(), availableVersion: null });
  const availableVersion = Effect.map(Ref.get(checked), (last) => last.availableVersion);
  const starting = yield* Lease.mutex(LockOrder.Locks.selfUpdate);
  const { dataDir } = options;
  const manifestUrl = options.manifestUrl ?? Releases.DEFAULT_MANIFEST_URL;
  const running = { version: VERSION, digest: options.imageDigest };
  const engineDown = (error: { readonly message: string }) =>
    UpdaterUnavailable.make({ detail: `containerd refused: ${error.message}`, cause: error });

  /** `launch.json`, or why this node cannot update or restart itself. */
  const launch = Effect.gen(function* () {
    if (dataDir === undefined) return UNMANAGED;
    const found = yield* Launch.read(dataDir).pipe(
      Effect.provideService(Host, host),
      Effect.option,
    );
    if (Option.exists(found, Option.isNone)) return UNMANAGED;
    const settings = Option.getOrUndefined(Option.flatten(found));
    const socket = settings?.env["ALLOCO_CONTAINERD_SOCKET"];
    if (settings === undefined || socket === undefined) {
      return "launch.json is unreadable, so this node cannot update or restart itself.";
    }
    const known: Known = { settings, dataDir, socket };
    return known;
  });

  const updater = containers.inspect(UPDATER_NAME).pipe(Effect.mapError(engineDown));

  const record = (dir: string) => Effect.provideService(UpdateRecord.read(dir), Host, host);

  const isUnfinished = ({ next }: UpdateRecord.UpdateRecord) => next !== "none";

  /** The last update or restart, unless it is over. */
  const unfinished =
    dataDir === undefined
      ? Effect.succeedNone
      : Effect.map(record(dataDir), Option.filter(isUnfinished));

  /**
   * The update or restart that is not settled yet, while there is one. A rollback restores the
   * store as it was before it began, so whatever an admin changes meanwhile would vanish.
   */
  const settling = unfinished.pipe(
    Effect.map(Option.map((last): Settling => last.kind)),
    Effect.catch((error) =>
      Effect.succeedSome<Settling>(error.isDiskError ? "disk" : "unreadable"),
    ),
  );

  const statusNow = Effect.fn("SelfUpdate.statusNow")(function* (release: Option.Option<Checked>) {
    const known = yield* launch;
    const read =
      dataDir === undefined
        ? Result.succeed(Option.none<UpdateRecord.UpdateRecord>())
        : yield* Effect.result(record(dataDir));
    const last = Result.getOrElse(read, () => Option.none());
    const reason = yield* Effect.gen(function* () {
      if (typeof known === "string") return known;
      if (Result.isFailure(read)) {
        return read.failure.isDiskError ? DISK_FAILED : UNREADABLE_RECORD;
      }
      const node = yield* containers.inspect(known.settings.name);
      return Option.exists(node, isRunning) ? null : notRunning(known);
    }).pipe(Effect.catch((error) => Effect.succeed(`containerd is unreachable: ${error.message}`)));
    const sibling = yield* updater.pipe(Effect.orElseSucceed(Option.none));
    const siblingRunning = Option.exists(sibling, isRunning);
    const status: Wire.SystemUpdateStatus = {
      version: VERSION,
      supported: reason === null,
      unsupportedReason: reason,
      inProgress: siblingRunning,
      needsRecovery: Option.exists(last, isUnfinished) && !siblingRunning,
      record: Option.getOrNull(Option.map(last, recordOf)),
      available: Option.getOrNull(
        Option.map(release, (found) => ({
          version: found.manifest.version,
          allocoImage: found.manifest.images.alloco,
          gatewayImage: found.manifest.images.gateway ?? null,
          builderImage: found.manifest.images.builder ?? null,
          checkedAt: DateTime.makeUnsafe(found.checkedAt),
          upToDate: Releases.isUpToDate(found, running),
        })),
      ),
      hostCommands: typeof known === "string" ? null : hostCommandsOf(known.dataDir),
    };
    return status;
  });

  const readable = (principal: Principal) =>
    authorizer.read(principal, (viewer) => viewer.require("system.read", {}));

  const status = (principal: Principal) =>
    Effect.andThen(
      readable(principal),
      Effect.flatMap(Ref.get(checked), ({ release }) => statusNow(release)),
    );

  /** Fetches the release feed and remembers the latest release until the node restarts. */
  const check = Effect.fn("SelfUpdate.check")(function* (principal: Principal) {
    yield* readable(principal);
    const release = yield* Releases.fetchLatest(manifestUrl).pipe(Effect.provideContext(context));
    const checkedAt = yield* Clock.currentTimeMillis;
    const next = Option.some({ ...release, checkedAt });
    const result = yield* statusNow(next);
    const { supported, inProgress, needsRecovery, available } = result;
    const version =
      supported && !inProgress && !needsRecovery && available !== null && !available.upToDate
        ? available.version
        : null;
    return yield* commits.commit(
      Effect.map(availableVersion, (previous) => ({
        result,
        hotUpdates: [Ref.set(checked, { release: next, availableVersion: version })],
        events: previous === version ? [] : [nodeIdentityChanged(checkedAt)],
      })),
    );
  });

  const conflict =
    (code: "update_in_progress" | "update_unavailable" | "update_unsupported") =>
    (detail: string) =>
      Conflict.make({ code, detail });

  /** Refuses while an updater still runs: it may not have read its manifest yet. */
  const refuseRunning = Effect.gen(function* () {
    const found = yield* updater;
    if (Option.exists(found, isRunning)) {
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

  /**
   * Starts the updater, which stops this node soon after. `prepare` runs once nothing else is
   * under way. The updater's container stays, with its log, until the next one.
   */
  const launchUpdater = Effect.fn("SelfUpdate.launchUpdater")(function* <E>(
    principal: Principal,
    kind: Kind,
    prepare: (launch: Known) => Effect.Effect<string, E>,
  ) {
    return yield* starting.use(() =>
      Effect.gen(function* () {
        const proof = yield* authorizer.authorize(principal, "system.update", {});
        const known = yield* launch;
        if (typeof known === "string") return yield* conflict("update_unsupported")(known);
        yield* refuseRunning;
        yield* refuseBusy;
        const { name } = known.settings;
        const node = yield* containers.inspect(name).pipe(Effect.mapError(engineDown));
        if (Option.isNone(node) || !isRunning(node.value)) {
          return yield* conflict("update_unsupported")(notRunning(known));
        }
        const version = yield* prepare(known);
        yield* dropLeftover;
        const updateId = yield* Ids.unprefixed();
        // The node's own release updates it, so an updater never meets a node it was not made for.
        const image = yield* Effect.orDie(decodeImageId(node.value.imageId));
        const spec = updaterSpec(known, image, updateId, kind);
        const containerId = yield* containers.create(spec).pipe(Effect.mapError(engineDown));
        // The history entry comes first, so a store that fails never leaves a restart nobody recorded.
        yield* authorizer
          .record(
            proof,
            Effect.fn("SelfUpdate.recordStart")(function* (recorded) {
              const appended = yield* appendNodeHistory({
                actor: recorded.actor,
                ...(kind === "update"
                  ? { verb: "system.update.started", detail: { updateId, version, containerId } }
                  : {
                      verb: "system.restart.started",
                      detail: { restartId: updateId, containerId },
                    }),
                at: yield* Clock.currentTimeMillis,
              });
              return { result: undefined, events: [appended] };
            }),
          )
          .pipe(Effect.tapError(() => Effect.ignore(containers.remove(containerId))));
        // When containerd's answer is lost, the updater may run all the same.
        yield* containers.start(containerId).pipe(
          Effect.mapError((error) =>
            UpdaterUnavailable.make({
              detail: `The updater may not have started: ${error.message}. Run \`alloco update status\` on the host.`,
              cause: error,
            }),
          ),
        );
        yield* Ref.update(checked, (last) => ({ ...last, availableVersion: null }));
        yield* logger.emit("update.launched", { updateId, kind, version, containerId });
        // Every panel open now says the node is updating, not down, once it stops.
        yield* bus.announceUpdating({ type: "node.updating", data: { kind } });
        return { updateId, version, containerId };
      }),
    );
  });

  /** Updates to the release that the last check found; the node stops soon after. */
  const start = Effect.fn("SelfUpdate.start")(function* (
    principal: Principal,
    input?: Wire.SystemUpdateStart,
  ) {
    const { updateId, version, containerId } = yield* launchUpdater(
      principal,
      "update",
      ({ dataDir: dir }) =>
        Effect.gen(function* () {
          const { release } = yield* Ref.get(checked);
          if (Option.isNone(release)) {
            return yield* conflict("update_unavailable")("Check for updates first.");
          }
          const { manifest } = release.value;
          if (input?.allocoImage !== undefined && input.allocoImage !== manifest.images.alloco) {
            return yield* conflict("update_unavailable")(
              `The checked release changed to ${manifest.version}; review it and confirm again.`,
            );
          }
          if (Releases.isUpToDate(release.value, running)) {
            return yield* conflict("update_unavailable")(
              `This node already runs ${VERSION}, the latest release.`,
            );
          }
          // Here already, so that a release this node cannot get never stops it.
          yield* Updater.targetImage(Releases.targetOf(manifest)).pipe(
            Effect.provideService(SelfContainers, containers),
            Effect.mapError((error) =>
              UpdaterUnavailable.make({ detail: error.message, cause: error }),
            ),
          );
          const text = yield* Effect.orDie(Releases.encodeManifest(manifest));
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
          return manifest.version;
        }),
    );
    const started: Wire.SystemUpdateStarted = { updateId, targetVersion: version, containerId };
    return started;
  });

  /** Whether this node can restart itself, and why not; callers authorize the read. */
  const restartable = Effect.map(launch, (known): Wire.NodeRestart => {
    const reason = typeof known === "string" ? known : null;
    return { supported: reason === null, unsupportedReason: reason };
  });

  /** Recreates the node with the image it runs. */
  const restart = Effect.fn("SelfUpdate.restart")(function* (principal: Principal) {
    const { updateId, containerId } = yield* launchUpdater(principal, "restart", () =>
      Effect.succeed(VERSION),
    );
    const started: Wire.SystemRestartStarted = { restartId: updateId, containerId };
    return started;
  });

  return { availableVersion, status, check, start, settling, restartable, restart };
});

export class SelfUpdate extends Context.Service<SelfUpdate>()("alloco/system/SelfUpdate", {
  make,
}) {}

/**
 * Needs `SelfContainers` for the node's own containerd and an `HttpClient` that reaches the release
 * feed (the public internet), each provided explicitly where the node is assembled.
 */
export const layer = (options: Options = {}) => Layer.effect(SelfUpdate, make(options));
