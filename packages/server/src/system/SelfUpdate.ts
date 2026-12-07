/**
 * One-click updates from Node › System. The node checks its release feed, then starts the offline
 * updater (`alloco update run`, `Updater.ts`) from the new release's image in a sibling container
 * (`alloco-updater`): the updater stops and replaces this very container, so it never runs in the
 * node process. The sibling gets only what `alloco update run` needs, as `install.sh` prints it:
 * host networking, `/data`, and the Docker socket's directory, all taken from `launch.json`.
 */
import { FileMode, Ids, type System as Wire, VERSION } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type RunOptions,
} from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { appendNodeHistory } from "#access/Users.ts";
import type { ImageFound, SelfSpec } from "#engine/SelfContainers.ts";
import { SelfContainers } from "#engine/SelfContainers.ts";
import { Host } from "#host/Host.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import { Logger } from "#observability/Logger.ts";
import { OperationBusy } from "#ops/Errors.ts";
import { Conflict, type NotFound, type StoreFailure } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { UpdaterUnavailable } from "./Errors.ts";
import * as Manifest from "./Manifest.ts";
import * as Releases from "./Releases.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export const UPDATER_NAME = "alloco-updater";
/** Marks the sibling this node started, carrying its update ID, so a leftover is ours to remove. */
export const UPDATER_LABEL = "alloco.updater";
export const MANIFEST_FILE = "update-manifest.json";
const LAUNCH_FILE = "launch.json";
/** Where the sibling mounts the node's data directory, as `install.sh`'s printed command does. */
const DATA_MOUNT = "/data";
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

interface Shape {
  readonly status: (
    principal: Principal,
  ) => Effect.Effect<Wire.SystemUpdateStatus, ReadFailure<Forbidden | NotFound> | Failure>;
  /** Fetches the release feed and remembers the latest release until the node restarts. */
  readonly check: (
    principal: Principal,
  ) => Effect.Effect<Wire.SystemUpdateStatus, ReadFailure<Forbidden | NotFound> | Failure>;
  /** Starts the updater beside the node and returns once it runs; the node stops soon after. */
  readonly start: (
    principal: Principal,
    input?: Wire.SystemUpdateStart,
    options?: RunOptions,
  ) => Effect.Effect<Wire.SystemUpdateStarted, RunFailure | Conflict | OperationBusy | Failure>;
}

export class SelfUpdate extends Context.Service<SelfUpdate, Shape>()("alloco/system/SelfUpdate") {}

interface Checked extends Releases.Release {
  readonly checkedAt: number;
}

const decodeSettings = Schema.decodeUnknownEffect(UpdateRecord.LaunchSettingsJson);

const targetOf = (bind: string) => bind.split(":")[1];
const dirname = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

/**
 * What the sibling mounts from `launch.json`: its `/data` bind and the Docker socket directory's
 * bind, with the socket path the node itself uses. Returns why not when `launch.json` lacks either.
 */
const mountsOf = (settings: UpdateRecord.LaunchSettings) => {
  const socket = settings.env["ALLOCO_DOCKER_SOCKET"];
  if (socket === undefined) return "launch.json names no ALLOCO_DOCKER_SOCKET";
  const data = settings.binds.find((bind) => targetOf(bind) === DATA_MOUNT);
  if (data === undefined) return `launch.json binds nothing at ${DATA_MOUNT}`;
  const docker = settings.binds.find((bind) => targetOf(bind) === dirname(socket));
  if (docker === undefined) return `launch.json binds nothing at ${dirname(socket)}`;
  return { socket, binds: [data, docker] };
};

/** The sibling container that runs `alloco update run` from `image`, built solely from `launch.json`. */
export const updaterSpec = (
  settings: UpdateRecord.LaunchSettings,
  image: SelfSpec["image"],
  updateId: string,
): SelfSpec | string => {
  const mounts = mountsOf(settings);
  if (typeof mounts === "string") return mounts;
  return {
    name: UPDATER_NAME,
    image,
    env: { ALLOCO_DOCKER_SOCKET: mounts.socket },
    binds: mounts.binds,
    networkMode: "host",
    ...(settings.usernsMode === undefined ? {} : { usernsMode: settings.usernsMode }),
    labels: { [UPDATER_LABEL]: updateId },
    restartPolicy: "no",
    cmd: [
      "alloco",
      "update",
      "run",
      "--manifest",
      `${DATA_MOUNT}/${MANIFEST_FILE}`,
      "--data-dir",
      DATA_MOUNT,
      "--container",
      settings.name,
      "--update-id",
      updateId,
    ],
  };
};

const UNMANAGED =
  "This node was not installed with install.sh (no launch.json), so it cannot update itself.";

const recordOf = (record: UpdateRecord.UpdateRecord): Wire.SystemUpdateRecord => ({
  updateId: record.updateId,
  stage: record.stage,
  targetVersion: record.to.version,
  failure: record.failure,
  updatedAt: DateTime.makeUnsafe(record.updatedAt),
});

const UnfinishedOperation = Schema.Struct({ id: Ids.OperationId });
const decodeUnfinished = Schema.decodeUnknownEffect(Schema.Array(UnfinishedOperation));

const unfinishedOperations = SqlClient.SqlClient.use(
  (sql) => sql`SELECT id FROM operations WHERE finished_at IS NULL ORDER BY created_at, id`,
).pipe(Effect.flatMap(decodeUnfinished), Effect.orDie);

const make = Effect.fn("SelfUpdate.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const containers = yield* SelfContainers;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const logger = yield* Logger;
  const context = yield* Effect.context<HttpClient.HttpClient>();
  const checked = yield* Ref.make(Option.none<Checked>());
  const starting = yield* LockOrder.mutex(LockOrder.Locks.selfUpdate);
  const { dataDir } = options;
  const manifestUrl = options.manifestUrl ?? Releases.DEFAULT_MANIFEST_URL;
  const running = { version: VERSION, digest: options.imageDigest };
  const engineDown = (error: { readonly message: string }) =>
    UpdaterUnavailable.make({ detail: `Docker refused: ${error.message}`, cause: error });

  /** `launch.json`, or why this node cannot update itself. */
  const launch = Effect.gen(function* () {
    if (dataDir === undefined) return UNMANAGED;
    const found = yield* host.readFile(dataDir, LAUNCH_FILE, { maxBytes: MAX_LAUNCH_BYTES }).pipe(
      Effect.map(Option.map((read) => new TextDecoder().decode(read.content))),
      Effect.orElseSucceed(() => Option.some("")),
    );
    if (Option.isNone(found)) return UNMANAGED;
    const settings = yield* decodeSettings(found.value).pipe(Effect.option);
    if (Option.isNone(settings)) {
      return "launch.json is unreadable, so this node cannot update itself.";
    }
    const mounts = mountsOf(settings.value);
    if (typeof mounts === "string") return `${mounts}, so this node cannot update itself.`;
    return settings.value;
  });

  const updater = containers.inspect(UPDATER_NAME).pipe(Effect.mapError(engineDown));

  const record = (dir: string) =>
    UpdateRecord.read(dir).pipe(
      Effect.provideService(Host, host),
      Effect.mapError((error) => UpdaterUnavailable.make({ detail: error.message })),
    );

  const statusNow = Effect.gen(function* () {
    const settings = yield* launch;
    const read =
      dataDir === undefined
        ? Option.some(Option.none<UpdateRecord.UpdateRecord>())
        : yield* Effect.option(record(dataDir));
    const unreadable = Option.isNone(read);
    const last = Option.flatten(read);
    const reason = yield* Effect.gen(function* () {
      if (typeof settings === "string") return settings;
      if (unreadable) return "update.json is unreadable: run `alloco update status` on the host.";
      const node = yield* containers.inspect(settings.name);
      if (Option.isNone(node) || !node.value.running) {
        return `Container ${settings.name} is not running, so the updater cannot replace it.`;
      }
      return null;
    }).pipe(Effect.catch((error) => Effect.succeed(`Docker is unreachable: ${error.message}`)));
    const sibling = yield* updater.pipe(Effect.orElseSucceed(Option.none));
    const siblingRunning = Option.exists(sibling, (found) => found.running);
    const unsettled = Option.exists(last, (found) => !UpdateRecord.isFinal(found.stage));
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
        })),
      ),
    };
    return status;
  });

  const readable = (principal: Principal) =>
    authorizer.read(principal, (viewer) => viewer.require("system.read", {}));

  const status: Shape["status"] = (principal) => Effect.andThen(readable(principal), statusNow);

  const check: Shape["check"] = Effect.fn("SelfUpdate.check")(function* (principal) {
    yield* readable(principal);
    const release = yield* Releases.fetchLatest(manifestUrl).pipe(Effect.provideContext(context));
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
    const last = dataDir === undefined ? Option.none() : yield* record(dataDir);
    if (Option.exists(last, (update) => !UpdateRecord.isFinal(update.stage))) {
      return yield* conflict("update_in_progress")(
        "An earlier update was interrupted before finishing. Run `alloco update run` on the host to finish or roll it back.",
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
        detail: `A container named ${UPDATER_NAME} exists that alloco did not start. Remove it (docker rm ${UPDATER_NAME}) and try again.`,
      });
    }
    yield* containers.remove(found.value.id).pipe(Effect.mapError(engineDown));
  });

  const prepareUpdater = Effect.fn("SelfUpdate.prepareUpdater")(function* (
    dir: string,
    settings: UpdateRecord.LaunchSettings,
    release: Releases.Release,
  ) {
    yield* refuseRunning;
    const busy = yield* readDb.read(unfinishedOperations);
    if (busy.length > 0) {
      return yield* OperationBusy.make({
        locks: ["node"],
        operations: busy.map((operation) => operation.id),
      });
    }
    const image = yield* releaseImage(release);
    const updateId = yield* Ids.unprefixed();
    const spec = updaterSpec(settings, image.id, updateId);
    if (typeof spec === "string") return yield* conflict("update_unsupported")(spec);
    yield* dropLeftover;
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
    const containerId = yield* containers.create(spec).pipe(Effect.mapError(engineDown));
    const started: Wire.SystemUpdateStarted = {
      updateId,
      targetVersion: release.manifest.version,
      containerId,
    };
    return { containerId, started };
  });

  const start: Shape["start"] = Effect.fn("SelfUpdate.start")(
    function* (principal, input, runOptions) {
      return yield* starting.withPermit(
        Effect.gen(function* () {
          const proof = yield* authorizer.authorize(
            principal,
            "system.update",
            {},
            input ?? {},
            runOptions,
          );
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
          yield* containers.start(containerId).pipe(
            Effect.mapError(engineDown),
            Effect.tapError(() => Effect.ignore(containers.remove(containerId))),
          );
          yield* logger.emit("update.launched", {
            updateId: started.updateId,
            version: started.targetVersion,
            containerId,
          });
          return started;
        }),
      );
    },
  );

  return SelfUpdate.of({ status, check, start });
});

/**
 * Needs `SelfContainers` for the node's own Docker and an `HttpClient` that reaches the release
 * feed (the public internet), each provided explicitly where the node is assembled.
 */
export const layer = (options: Options = {}) => Layer.effect(SelfUpdate, make(options));
