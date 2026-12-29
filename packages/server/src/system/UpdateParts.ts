import { type FileMode, ReadinessCheck } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import type { SelfContainer } from "@alloco/runtime/engine/SelfObjects.ts";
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

import { PRIVATE_FILE } from "#store/Preflight.ts";

import { OfflineFailed } from "./SystemErrors.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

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

/** What an image of alloco names its release in. */
export const VERSION_LABEL = "org.opencontainers.image.version";
export const DATABASE = "alloco.db";
/** For how long a node must stay ready before it is accepted. */
export const DEFAULT_SETTLE_SECONDS = 15;
/** A jump of the wall clock must not move a deadline. */
const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));
const PROBE_TIMEOUT = Duration.seconds(5);
const REMOVE_TRIES = 10;

export interface Timing {
  readonly pollEvery: Duration.Duration;
  readonly stopTimeoutSeconds: number;
}

/** Holds `updater.lock` for the scope: no update, install or recovery runs alongside. */
export const holdUpdaterLock = Effect.fn("UpdateParts.holdUpdaterLock")(function* (
  dataDir: string,
) {
  const host = yield* Host;
  const lock = `${dataDir}/updater.lock`;
  yield* host.acquireStoreLock(lock).pipe(
    Effect.catchTags({
      LockHeld: () =>
        OfflineFailed.make({
          detail: `Another update, install or recovery is using ${lock}. Wait for it to finish.`,
        }),
    }),
  );
});

/** Refuses while an update is not over, or cannot be read to tell. */
export const refuseUnfinished = Effect.fn("UpdateParts.refuseUnfinished")(function* (
  dataDir: string,
  otherwise = "",
) {
  const found = yield* UpdateRecord.read(dataDir);
  if (Option.isNone(found) || found.value.next === "none") return;
  const { updateId, to, stage } = found.value;
  return yield* OfflineFailed.make({
    detail: `Update ${updateId} to ${to.version} is not finished (${stage}). Run \`alloco update resume\` to finish it first.${otherwise}`,
  });
});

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

interface ReadyAnswer extends Schema.Schema.Type<typeof ReadyBody> {
  readonly ready: boolean;
  readonly readyId?: string | undefined;
}

const lacking = (answer: ReadyAnswer) =>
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

export const probeReady = (base: string) =>
  getReady(base).pipe(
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
    Effect.timeout(PROBE_TIMEOUT),
    Effect.orElseSucceed(Option.none<ReadyAnswer>),
  );

/**
 * Why the started container is not the one to keep. A start resets `restartCount`, so any other
 * count means a boot failed, which `mayRestart` allows.
 */
export const fallen = (found: Option.Option<SelfContainer>, mayRestart: boolean) => {
  if (Option.isNone(found)) return "its container is missing";
  const { running, restarting, restartCount } = found.value;
  if (mayRestart) return running || restarting ? undefined : "the container exited";
  if (restartCount > 0) return `the container restarted ${restartCount} time(s)`;
  return running && !restarting ? undefined : "the container exited";
};

/** Waits until the node stays ready, or says why it does not. */
export const awaitReady = Effect.fn("UpdateParts.awaitReady")(function* (
  node: {
    readonly base: string;
    readonly name: string;
    readonly pollEvery: Duration.Duration;
    readonly deadlineSeconds: number;
    readonly settleSeconds: number;
    readonly mayRestart: boolean;
  },
  wrong: (answer: ReadyAnswer) => string | undefined,
) {
  const containers = yield* SelfContainers;
  const deadline = (yield* monotonicMillis) + node.deadlineSeconds * 1000;
  const look = Effect.fnUntraced(function* () {
    const answer = yield* probeReady(node.base);
    const at = yield* monotonicMillis;
    const missing = Option.match(answer, {
      onNone: () => "it does not answer",
      onSome: (found) => wrong(found) ?? (found.ready ? undefined : lacking(found)),
    });
    // A node that crashes and starts again may answer each time it is asked.
    const found = yield* Effect.option(containers.inspect(node.name));
    const gone = Option.isSome(found) ? fallen(found.value, node.mayRestart) : undefined;
    return { at, missing, gone };
  });
  let readySince: number | undefined;
  let seen = yield* look();
  while (seen.gone === undefined && (seen.missing === undefined || seen.at < deadline)) {
    readySince = seen.missing === undefined ? (readySince ?? seen.at) : undefined;
    if (readySince !== undefined && seen.at - readySince >= node.settleSeconds * 1000) {
      return undefined;
    }
    yield* Effect.sleep(node.pollEvery);
    seen = yield* look();
  }
  return seen.gone ?? `after ${node.deadlineSeconds}s, ${seen.missing}`;
});

/** Why `container` is not the node that uses `dataDir`, if it is not. */
export const otherNode = ({ name, env }: SelfContainer, dataDir: string) =>
  env["ALLOCO_DATA_DIR"] === dataDir
    ? undefined
    : `Container ${name} does not use the data directory ${dataDir}. Name the node that does with --container.`;
