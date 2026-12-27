import { FileMode, ReadinessCheck } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import type { ImageId, SelfContainer, SelfSpec } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type LaunchSettings, LaunchSettingsJson, type Role, ticketOf } from "./UpdateRecord.ts";

class UpdateStepFailed extends Schema.TaggedError<UpdateStepFailed>()("UpdateStepFailed", {
  step: Schema.String,
  detail: Schema.String,
  /** Nothing is known to have failed: the update stays where it is, for `alloco update resume`. */
  undecided: Schema.Boolean.pipe(Schema.optionalKey),
}) {
  override get message() {
    return `${this.step}: ${this.detail}`;
  }
}

const isStepFailed = Schema.is(UpdateStepFailed);

export const failedAs =
  (step: string) =>
  <A, E extends { readonly _tag: string; readonly message?: string }, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, UpdateStepFailed, R> =>
    Effect.mapError(effect, (error) =>
      isStepFailed(error)
        ? error
        : UpdateStepFailed.make({
            step,
            detail:
              error.message === undefined || error.message === "" ? error._tag : error.message,
          }),
    );

export const refuse = (step: string, detail: string) =>
  Effect.fail(UpdateStepFailed.make({ step, detail }));

export const undecided = (step: string, detail: string) =>
  Effect.fail(UpdateStepFailed.make({ step, detail, undecided: true }));

/** The output of the last release that failed in an update, beside the nodes' logs. */
export const failedLogOf = ({ logDir }: LaunchSettings) => `${logDir}/alloco-failed.log`;
/** Container label carrying the update ticket so reruns identify updater-owned containers. */
export const UPDATE_LABEL = "alloco.update";
/** What an image of alloco names its release in. */
export const VERSION_LABEL = "org.opencontainers.image.version";
export const DATABASE = "alloco.db";
export const LAUNCH_FILE = "launch.json";
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
export const DEFAULT_SETTLE_SECONDS = 15;
/** Uses the monotonic clock so wall-clock jumps mid-update cannot shift deadlines. */
export const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) =>
  Number(nanos / 1_000_000n),
);
const PROBE_TIMEOUT = Duration.seconds(5);
const REMOVE_TRIES = 10;

export interface Timing {
  readonly pollEvery: Duration.Duration;
  readonly stopTimeoutSeconds: number;
}

/** Acquires `updater.lock`, serializing `alloco update run` and `alloco install` against `dataDir`. */
export const holdUpdaterLock = (dataDir: string) =>
  Effect.flatMap(Host, (host) => host.acquireStoreLock(`${dataDir}/updater.lock`));

export const baseUrlOf = (settings: LaunchSettings) =>
  `http://127.0.0.1:${settings.env["ALLOCO_PORT"] ?? "4180"}`;

/**
 * Ends the container for good. containerd may be starting it again from labels it read earlier, and
 * then writes those back, which undoes a stop or a rename. Nothing brings back an ID.
 */
export const removeContainer = Effect.fn("UpdateParts.removeContainer")(function* (
  id: ContainerId,
  timing: Timing,
  options: { readonly keepLog?: boolean } = {},
) {
  const containers = yield* SelfContainers;
  yield* containers.stop(id, { timeoutSeconds: timing.stopTimeoutSeconds }).pipe(
    Effect.andThen(containers.remove(id, options)),
    Effect.catchTags({ EngineNotFound: () => Effect.void }),
    // One that started in between cannot be removed: it is stopped again first.
    Bounded.retry({ times: REMOVE_TRIES, schedule: Schedule.spaced(timing.pollEvery) }),
  );
});

export const copyDurably = Effect.fn("UpdateParts.copyDurably")(function* (
  source: string,
  dir: string,
  to: string,
  mode: FileMode.FileMode = PRIVATE_FILE,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  const hash = Crypto.sha256Stream();
  const content = fs.stream(source).pipe(
    Stream.tap((chunk) =>
      Effect.sync(() => {
        hash.update(chunk);
      }),
    ),
  );
  yield* host.writeStreamToFile(dir, to, content, {
    mode,
    maxBytes: Number.MAX_SAFE_INTEGER,
  });
  return hash.digestHex();
});

export const sha256Of = Effect.fn("UpdateParts.sha256Of")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = Crypto.sha256Stream();
  yield* Bounded.each(fs.stream(file), (chunk) =>
    Effect.sync(() => {
      hash.update(chunk);
    }),
  );
  return hash.digestHex();
});

export const verifyCopy = Effect.fn("UpdateParts.verifyCopy")(function* (
  file: string,
  expected: string,
) {
  const actual = yield* sha256Of(file);
  if (actual !== expected) {
    return yield* refuse(
      "restore",
      `${file} has SHA-256 ${actual}, not the ${expected} recorded when it was copied`,
    );
  }
});

/** Removes SQLite WAL/SHM sidecars so a restored database does not replay stale logs. */
export const dropSidecars = Effect.fn("UpdateParts.dropSidecars")(function* (
  dataDir: string,
  database: string,
) {
  const host = yield* Host;
  yield* host.removePath(dataDir, `${database}-wal`);
  yield* host.removePath(dataDir, `${database}-shm`);
});

const ReadyBody = Schema.Struct({
  version: Schema.String,
  buildId: Schema.String,
  checks: Schema.Array(ReadinessCheck),
});

export interface ReadyAnswer extends Schema.Schema.Type<typeof ReadyBody> {
  readonly ready: boolean;
  readonly readyId?: string | undefined;
}

export const lacking = (answer: ReadyAnswer) =>
  answer.checks
    .filter((check) => !check.ready)
    .map((check) => `${check.name}: ${check.detail}`)
    .join("; ") || "it says it is not ready";

/** Releases serve readiness at one of these, and a rollback starts an older release than this one. */
const READY_PATHS = ["/v1/ready", "/v1/readyz"] as const;

const getReady = Effect.fn("UpdateParts.getReady")(function* (base: string) {
  const http = yield* HttpClient.HttpClient;
  const [path, otherPath] = READY_PATHS;
  const response = yield* http.get(`${base}${path}`);
  return response.status === 404 ? yield* http.get(`${base}${otherPath}`) : response;
});

export const probeReady = Effect.fn("UpdateParts.probeReady")(function* (
  base: string,
  within: Duration.Duration = PROBE_TIMEOUT,
) {
  return yield* getReady(base).pipe(
    Effect.flatMap((response) =>
      response.status === 200 || response.status === 503
        ? response.pipe(
            HttpClientResponse.schemaBodyJson(ReadyBody),
            Effect.map((body): ReadyAnswer => ({
              ...body,
              ready: response.status === 200,
              readyId: response.headers["x-alloco-ready"],
            })),
            Effect.asSome,
          )
        : Effect.succeedNone,
    ),
    Effect.timeoutOrElse({
      duration: Duration.min(PROBE_TIMEOUT, within),
      orElse: () => Effect.succeedNone,
    }),
    Effect.orElseSucceed(Option.none<ReadyAnswer>),
  );
});

export interface NodeImage<Id extends string = ImageId> {
  readonly id: Id;
  readonly digest: string | undefined;
}

/**
 * Builds the node container spec solely from `settings`, `image`, and optional update role so
 * any update or rollback step can recreate the container without inspecting an old one.
 */
export const nodeSpec = <Id extends string = ImageId>(
  settings: LaunchSettings,
  image: NodeImage<Id>,
  update?: { readonly updateId: string; readonly role: Role },
): Omit<SelfSpec, "image"> & { readonly image: Id } => {
  const ticket = update === undefined ? undefined : ticketOf(update.updateId, update.role);
  return {
    name: settings.name,
    image: image.id,
    env: {
      ...settings.env,
      // Identifies the node container itself so foreign-writer volume checks exclude it.
      ALLOCO_NODE_CONTAINER: settings.name,
      // Pins contained archive workers to the node's own image.
      ALLOCO_IMAGE: image.id,
      ...(image.digest === undefined ? {} : { ALLOCO_IMAGE_DIGEST: image.digest }),
      ...(ticket === undefined ? {} : { ALLOCO_UPDATE_ID: ticket }),
    },
    mounts: settings.mounts,
    logDir: settings.logDir,
    labels: { ...settings.labels, ...(ticket === undefined ? {} : { [UPDATE_LABEL]: ticket }) },
    restartPolicy: "always",
  };
};

const decodeSettings = Schema.decodeUnknownEffect(LaunchSettingsJson);

/** Why `container` is not the node that uses `dataDir`, if it is not. */
export const otherNode = ({ name, env }: SelfContainer, dataDir: string) =>
  env["ALLOCO_DATA_DIR"] === dataDir
    ? undefined
    : `Container ${name} does not use the data directory ${dataDir}. Name the node that does with --container.`;

export const readSettings = Effect.fn("UpdateParts.readSettings")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(file);
  return yield* decodeSettings(text);
});
