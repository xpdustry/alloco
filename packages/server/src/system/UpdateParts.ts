import { FileMode, ReadinessCheck } from "@alloco/contract";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Crypto from "#crypto/Crypto.ts";
import type { ContainerId } from "#engine/Objects.ts";
import {
  type BindMount,
  type ImageId,
  type SelfContainer,
  SelfContainers,
  type SelfSpec,
} from "#engine/SelfContainers.ts";
import * as Bounded from "#fibers/Bounded.ts";
import { Host } from "#host/Host.ts";

import { layoutOf } from "./InstallSettings.ts";
import { type LaunchSettings, LaunchSettingsJson, type Role, ticketOf } from "./UpdateRecord.ts";

class UpdateStepFailed extends Schema.TaggedError<UpdateStepFailed>()("UpdateStepFailed", {
  step: Schema.String,
  detail: Schema.String,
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

export const OLD_NAME = "alloco-old";
/** Stopped failed candidate retained for log inspection until the next update begins. */
export const FAILED_NAME = "alloco-failed";
/** Container label carrying the update ticket so reruns identify updater-owned containers. */
export const UPDATE_LABEL = "alloco.update";
export const DATABASE = "alloco.db";
export const LAUNCH_FILE = "launch.json";
/** Where the node and its updater mount the node's data directory. */
export const DATA_MOUNT = "/data";
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const PROBE_TIMEOUT = Duration.seconds(5);
const STOPPED_POLLS = 60;

export interface Timing {
  readonly pollEvery: Duration.Duration;
  readonly stopTimeoutSeconds: number;
}

/** Acquires `updater.lock`, serializing `alloco update run` and `alloco install` against `dataDir`. */
export const holdUpdaterLock = (dataDir: string) =>
  Effect.flatMap(Host, (host) => host.acquireStoreLock(`${dataDir}/updater.lock`));

export const baseUrlOf = (settings: LaunchSettings) =>
  `http://127.0.0.1:${settings.env["ALLOCO_PORT"] ?? "4180"}`;

const awaitStopped = Effect.fn("UpdateParts.awaitStopped")(function* (
  id: ContainerId,
  timing: Timing,
) {
  const containers = yield* SelfContainers;
  for (let poll = 0; poll < STOPPED_POLLS; poll++) {
    const found = yield* containers.inspect(id);
    if (Option.isNone(found) || !found.value.running) return;
    yield* Effect.sleep(timing.pollEvery);
  }
  return yield* refuse("stop", `container ${id} still runs after it was stopped`);
});

/**
 * Sets restart policy to `no`, stops the container, and waits until Docker reports it stopped.
 * Docker rejects `update` between crash-loop restarts ("container not running"), so a failed
 * policy update stops the container first and retries.
 */
export const parkContainer = Effect.fn("UpdateParts.parkContainer")(function* (
  container: SelfContainer,
  timing: Timing,
) {
  const containers = yield* SelfContainers;
  const stop = containers.stop(container.id, { timeoutSeconds: timing.stopTimeoutSeconds });
  yield* containers
    .setRestartPolicy(container.id, "no")
    .pipe(
      Effect.catch(() => Effect.andThen(stop, containers.setRestartPolicy(container.id, "no"))),
    );
  yield* stop;
  yield* awaitStopped(container.id, timing);
});

export const copyDurably = Effect.fn("UpdateParts.copyDurably")(function* (
  source: string,
  dir: string,
  to: string,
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
    mode: PRIVATE_FILE,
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
}

export const lacking = (answer: ReadyAnswer) =>
  answer.checks
    .filter((check) => !check.ready)
    .map((check) => `${check.name}: ${check.detail}`)
    .join("; ") || "it says it is not ready";

export const probeReady = Effect.fn("UpdateParts.probeReady")(function* (
  base: string,
  within: Duration.Duration = PROBE_TIMEOUT,
) {
  const http = yield* HttpClient.HttpClient;
  return yield* http.get(`${base}/v1/readyz`).pipe(
    Effect.flatMap((response) =>
      response.status === 200 || response.status === 503
        ? response.pipe(
            HttpClientResponse.schemaBodyJson(ReadyBody),
            Effect.map((body): ReadyAnswer => ({ ...body, ready: response.status === 200 })),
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

/**
 * Env naming the directories the node keeps its state in, at the targets `launch.json` binds them
 * to. Only the installer’s memory-backed managed directory can be recreated after a reboot.
 */
const DURABLE_ENV = ["ALLOCO_DATA_DIR", "ALLOCO_VOLUMES_DIR", "ALLOCO_BACKUPS_DIR"];

/**
 * Splits `launch.json`'s binds: those of the durable directories become bind mounts that fail
 * closed, so an unmounted data disk stops the node instead of an empty directory on `/` starting
 * a fresh installation. Named volumes and binds with other options stay as they are.
 */
export const mountsOf = (settings: LaunchSettings) => {
  const durable = new Set(DURABLE_ENV.map((name) => settings.env[name]));
  const managed = settings.env["ALLOCO_MANAGED_DIR"];
  const volumes = settings.env["ALLOCO_VOLUMES_DIR"];
  const ephemeral =
    volumes !== undefined &&
    volumes.endsWith("/volumes") &&
    layoutOf(volumes.slice(0, -"/volumes".length)).managedDir === managed &&
    settings.binds.includes(`${managed}:${managed}`);
  if (managed !== undefined && !ephemeral) durable.add(managed);
  const binds: Array<string> = [];
  const mounts: Array<BindMount> = [];
  for (const bind of settings.binds) {
    const [source = "", target = "", options = "rw", ...rest] = bind.split(":");
    if (
      durable.has(target) &&
      source.startsWith("/") &&
      rest.length === 0 &&
      (options === "rw" || options === "ro")
    ) {
      mounts.push({ source, target, readOnly: options === "ro" });
    } else binds.push(bind);
  }
  return { binds, mounts };
};

const targetOf = (bind: string) => bind.split(":")[1];
const dirname = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

/**
 * What an updater container mounts from `launch.json`: its `/data` bind and the Docker socket
 * directory's, with the socket path the node itself uses. Returns why not when either is missing.
 */
export const updaterMounts = (settings: LaunchSettings) => {
  const socket = settings.env["ALLOCO_DOCKER_SOCKET"];
  if (socket === undefined) return "launch.json names no ALLOCO_DOCKER_SOCKET";
  const data = settings.binds.find((bind) => targetOf(bind) === DATA_MOUNT);
  if (data === undefined) return `launch.json binds nothing at ${DATA_MOUNT}`;
  const docker = settings.binds.find((bind) => targetOf(bind) === dirname(socket));
  if (docker === undefined) return `launch.json binds nothing at ${dirname(socket)}`;
  return { socket, data, docker };
};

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
    ...mountsOf(settings),
    networkMode: settings.networkMode,
    ...(settings.usernsMode === undefined ? {} : { usernsMode: settings.usernsMode }),
    labels: { ...settings.labels, ...(ticket === undefined ? {} : { [UPDATE_LABEL]: ticket }) },
    restartPolicy: "always",
    ...(settings.capAdd === undefined ? {} : { capAdd: settings.capAdd }),
  };
};

const decodeSettings = Schema.decodeUnknownEffect(LaunchSettingsJson);

export const readSettings = Effect.fn("UpdateParts.readSettings")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(file);
  return yield* decodeSettings(text);
});
