/**
 * Five-step build pipeline under `node:builds`: prepare -> fetch -> buildkit -> load -> cleanup.
 * Build-level failures (bad ref, Dockerfile error, disk full, timeout, cancel) settle the `builds`
 * row so remaining steps skip to `cleanup`; only engine or journal errors pause for recovery.
 */
import { Ids, System } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { Engine } from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import { Host } from "#host/Host.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import { StepFailed, StepRefused } from "#ops/Errors.ts";
import * as Journal from "#ops/Journal.ts";
import * as Steps from "#ops/Steps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";

import { BUILDER_USER, BuildKit, type BuildJob, type BuildOutcome, imageTag } from "./BuildKit.ts";
import { BuildLogs } from "./BuildLogs.ts";
import * as BuildObjects from "./BuildObjects.ts";
import * as BuildRows from "./BuildRows.ts";
import * as FetchScript from "./FetchScript.ts";
import * as GitReach from "./GitReach.ts";

const BUILD_STEPS = {
  prepare: "build.prepare",
  fetch: "build.fetch",
  build: "build.buildkit",
  load: "build.load",
  cleanup: "build.cleanup",
} as const;

const Build = Schema.Struct({ buildId: Ids.BuildId });
const Limited = Schema.Struct({ buildId: Ids.BuildId, limits: System.BuildSettings });
/** Persisted absolute deadline per load attempt so restarts do not reset the timeout. */
const LoadDeadline = Schema.Struct({ attempt: Schema.Int, deadline: Schema.Int });

export interface Options {
  /** Pinned alloco worker image used for scratch ownership handover and git fetch. */
  readonly workerImage: string;
  /** Filesystem paths checked for free disk headroom before `docker load`; defaults to `DEFAULT_IMAGE_STORES`. */
  readonly imageStores?: ReadonlyArray<string> | undefined;
  readonly cancelPoll?: Duration.Input | undefined;
  readonly lookup?: GitReach.Lookup | undefined;
  /** Node public addresses blocked from git fetch to prevent SSRF to local ports/gateway. */
  readonly nodeAddresses?: ReadonlyArray<string> | undefined;
  readonly interfaceAddresses?: (() => ReadonlyArray<string>) | undefined;
}

export const stepsOf = (
  buildId: Ids.BuildId,
  limits: System.BuildSettings,
): ReadonlyArray<Steps.StepDefinition> => [
  { tag: BUILD_STEPS.prepare, input: { buildId, limits } },
  { tag: BUILD_STEPS.fetch, input: { buildId, limits } },
  { tag: BUILD_STEPS.build, input: { buildId, limits } },
  { tag: BUILD_STEPS.load, input: { buildId, limits } },
  { tag: BUILD_STEPS.cleanup, input: { buildId } },
];

export const DEFAULT_IMAGE_STORES: ReadonlyArray<string> = [
  "/var/lib/docker",
  "/var/lib/containerd",
];

const GiB = 1024 ** 3;
const TAIL_LINES = 6;
/** Minimum fraction of each image-store filesystem kept free during `docker load`. */
const STORE_RESERVE = 0.1;

const tail = (logs: string) =>
  Arr.join(
    Arr.takeRight(Arr.filter(Arr.map(Str.split(logs, "\n"), Str.trim), Str.isNonEmpty), TAIL_LINES),
    "\n",
  );

const withTail = (summary: string, logs: string) => {
  const last = tail(logs);
  return last === "" ? summary : `${summary}\n${last}`;
};

const buildError = (outcome: Exclude<BuildOutcome, { readonly status: "ok" }>, job: BuildJob) => {
  switch (outcome.status) {
    case "failed":
      return withTail("The build failed.", outcome.logs);
    case "disk_full":
      return withTail(
        `The build ran out of its ${Math.round(job.limits.diskBytes / GiB)} GiB disk.`,
        outcome.logs,
      );
    case "timed_out":
      return withTail(
        `The build ran past its ${job.limits.timeoutMinutes}-minute limit.`,
        outcome.logs,
      );
    case "vanished":
      return "The builder's container was removed before it finished.";
  }
};

type WorkerOutcomeTag =
  | "WorkerFailed"
  | "WorkerTimedOut"
  | "WorkerDiskCapReached"
  | "WorkerVanished";

const isWorkerOutcome = (error: {
  readonly _tag: string;
}): error is Extract<Steps.RunWorkerFailure, { readonly _tag: WorkerOutcomeTag }> =>
  error._tag === "WorkerFailed" ||
  error._tag === "WorkerTimedOut" ||
  error._tag === "WorkerDiskCapReached" ||
  error._tag === "WorkerVanished";

const workerLogs = (error: { readonly _tag: string }) =>
  "logs" in error && typeof error.logs === "string" ? error.logs : "";

const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });
const CredentialRow = Schema.Struct({
  address: Schema.String,
  credential_secret_version_id: Schema.NullOr(Ids.SecretVersionId),
});

const organisationOf = (project: Ids.ProjectId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT organisation_id FROM projects WHERE id = ${project}`.pipe(
      Rows.oneOr(OrgRow, () => StepFailed.make({ reason: `project ${project} is gone` })),
      Effect.map((row) => row.organisation_id),
    ),
  );

const credentialOf = (row: BuildRows.Row) =>
  row.integration_id === null
    ? Effect.succeed(
        Option.none<{ readonly address: string; readonly version: Ids.SecretVersionId }>(),
      )
    : Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const org = yield* organisationOf(row.project_id);
        const found = yield* sql`
          SELECT address, credential_secret_version_id FROM integrations
          WHERE id = ${row.integration_id} AND organisation_id = ${org} AND kind = 'git'
        `.pipe(Rows.oneOption(CredentialRow));
        return Option.flatMap(found, ({ address, credential_secret_version_id: version }) =>
          version === null ? Option.none() : Option.some({ address, version }),
        );
      });

const budgetDetail = (error: {
  readonly resource: "cpu" | "memory";
  readonly requested: number;
  readonly available: number;
}) =>
  error.resource === "cpu"
    ? `The organisation has ${error.available} millicores of CPU left, and a build takes ${error.requested}.`
    : `The organisation has ${Math.floor(error.available / 1024 ** 2)} MiB of memory left, and a build takes ${Math.floor(error.requested / 1024 ** 2)} MiB.`;

interface Shape {
  readonly steps: Readonly<Record<string, Steps.StepHandler>>;
}

export class BuildSteps extends Context.Service<BuildSteps, Shape>()("alloco/builds/BuildSteps") {}

const make = Effect.fn("BuildSteps.make")(function* (options: Options) {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const buildKit = yield* BuildKit;
  const logs = yield* BuildLogs;
  const host = yield* Host;
  const commits = yield* CommitCoordinator;
  const imageStores = options.imageStores ?? DEFAULT_IMAGE_STORES;
  const cancelPoll = options.cancelPoll ?? "250 millis";
  const lookup = options.lookup ?? GitReach.systemLookup;
  const interfaceAddresses = options.interfaceAddresses ?? GitReach.interfaceAddresses;

  const whileCancellable = <A, E, R>(
    context: Steps.StepContext,
    row: BuildRows.Row,
    effect: Effect.Effect<A, E, R>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* readDb.read(BuildRows.rowOf(row.id)).pipe(
          Effect.flatMap((current) =>
            current.cancel_requested_at === null
              ? Effect.void
              : BuildObjects.stopWorkers(engine, context.operationId),
          ),
          Effect.ignore,
          Effect.andThen(Effect.sleep(cancelPoll)),
          Effect.forever,
          Effect.forkScoped,
        );
        return yield* effect;
      }),
    );

  const scratchOf = (build: Ids.BuildId) => BuildObjects.scratchName(engine.installation, build);

  const settle = (context: Steps.StepContext, row: BuildRows.Row, ended: BuildRows.Outcome) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      context.commitStepData(
        Effect.gen(function* () {
          const latest = yield* BuildRows.rowOf(row.id);
          const effective: BuildRows.Outcome =
            ended.outcome === "succeeded" && latest.cancel_requested_at !== null
              ? { outcome: "cancelled", error: "Cancelled before it finished." }
              : ended;
          const events = yield* BuildRows.finish(latest, effective, now);
          return { result: undefined, events };
        }),
      ),
    );

  const fail = (context: Steps.StepContext, row: BuildRows.Row, error: string) =>
    settle(context, row, { outcome: "failed", error });

  const wasCancelled = (build: Ids.BuildId) =>
    Effect.map(
      readDb.read(BuildRows.rowOf(build)),
      (current) => current.cancel_requested_at !== null,
    );

  const failOrCancel = Effect.fn("BuildSteps.failOrCancel")(function* (
    context: Steps.StepContext,
    row: BuildRows.Row,
    error: string,
  ) {
    return (yield* wasCancelled(row.id))
      ? yield* settle(context, row, { outcome: "cancelled", error: "Cancelled while it ran." })
      : yield* fail(context, row, error);
  });

  const live = Effect.fn("BuildSteps.live")(function* (
    context: Steps.StepContext,
    build: Ids.BuildId,
  ) {
    const row = yield* readDb.read(BuildRows.rowOf(build));
    if (row.outcome !== null) return Option.none<BuildRows.Row>();
    if (row.cancel_requested_at !== null) {
      yield* settle(context, row, { outcome: "cancelled", error: "Cancelled before it finished." });
      return Option.none<BuildRows.Row>();
    }
    return Option.some(row);
  });

  /** Runs a worker and settles worker-level failures on the `builds` row instead of failing the step. */
  const ranOrSettled = Effect.fn("BuildSteps.ranOrSettled")(function* (
    context: Steps.StepContext,
    row: BuildRows.Row,
    request: Steps.StepWorkerRequest,
    summary: string,
  ) {
    if (yield* wasCancelled(row.id)) {
      yield* settle(context, row, { outcome: "cancelled", error: "Cancelled before it finished." });
      return Option.none();
    }
    const ran = yield* Effect.result(whileCancellable(context, row, context.runWorker(request)));
    if (Result.isSuccess(ran)) return Option.some(ran.success);
    if (!isWorkerOutcome(ran.failure)) {
      if (ran.failure._tag === "EngineConflict" && (yield* wasCancelled(row.id))) {
        yield* settle(context, row, { outcome: "cancelled", error: "Cancelled while it ran." });
        return Option.none();
      }
      return yield* ran.failure;
    }
    const reason =
      ran.failure._tag === "WorkerTimedOut" ? `${summary} It ran past its time limit.` : summary;
    yield* failOrCancel(context, row, withTail(reason, workerLogs(ran.failure)));
    return Option.none();
  });

  const admitted = (context: Steps.StepContext, row: BuildRows.Row, limits: System.BuildSettings) =>
    readDb
      .read(
        Effect.flatMap(organisationOf(row.project_id), (org) =>
          BudgetUsage.admitWork(org, {
            cpuMillis: limits.cpuMillis,
            memoryBytes: limits.memoryBytes,
          }),
        ),
      )
      .pipe(
        Effect.as(true),
        Effect.catchTags({
          BudgetExceeded: (error) => Effect.as(fail(context, row, budgetDetail(error)), false),
        }),
      );

  const discardImage = Effect.fn("BuildSteps.discardImage")(function* (build: Ids.BuildId) {
    if (!(yield* readDb.read(BuildRows.discardable(build)))) return;
    yield* engine.removeImage(imageTag(build)).pipe(
      Effect.catchTags({
        EngineNotFound: () => Effect.void,
        EngineConflict: (error) =>
          Effect.logWarning("built image kept: in use", build, error.detail),
      }),
    );
  });

  const settleAbandoned = (row: BuildRows.Row, failure: string | undefined) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      commits.commit(
        Effect.map(
          BuildRows.finish(
            row,
            row.cancel_requested_at !== null
              ? { outcome: "cancelled", error: "Cancelled while waiting for recovery." }
              : failure !== undefined
                ? { outcome: "failed", error: failure }
                : { outcome: "cancelled", error: "Abandoned while waiting for recovery." },
            now,
          ),
          (events) => ({ result: undefined, events }),
        ),
      ),
    );

  const failureOf = (operation: Option.Option<Journal.OperationRecord>) =>
    Option.getOrUndefined(
      Option.flatMap(operation, (found) =>
        Option.map(
          Arr.findFirst(found.steps, (step) => step.state === "failed"),
          (step) => step.checkpoint.failure ?? found.error ?? "A build step failed.",
        ),
      ),
    );

  /** Removes build containers, scratch volume, and discardable image only on confirmed `abandon` (retries still need scratch). */
  const discardOnAbandon = (context: Steps.CleanupContext) =>
    context.reason !== "abandon"
      ? Effect.void
      : Effect.all(
          [
            readDb.read(BuildRows.selectRows({ operation: context.operationId })),
            readDb.read(Journal.readOperation(context.operationId)),
          ],
          { concurrency: 1 },
        ).pipe(
          Effect.flatMap(([rows, operation]) =>
            Effect.forEach(
              rows,
              (row) =>
                settleAbandoned(row, failureOf(operation)).pipe(
                  Effect.andThen(BuildObjects.removeAll(engine, row.id, context.operationId)),
                  Effect.andThen(discardImage(row.id)),
                ),
              { concurrency: 1, discard: true },
            ),
          ),
        );

  const prepare = Steps.define(Limited, {
    run: Effect.fn("BuildSteps.prepare")(function* (context, input) {
      const found = yield* live(context, input.buildId);
      if (Option.isNone(found)) return;
      const row = found.value;
      if (!(yield* admitted(context, row, input.limits))) return;
      yield* BuildObjects.ensureNetwork(engine);
      const scratch = scratchOf(row.id);
      yield* engine.createVolume({
        name: scratch,
        kind: "build-scratch",
        labels: { [Label.build]: row.id, [Label.operation]: context.operationId },
      });
      // New Docker volumes are root-owned; transfer ownership to `BUILDER_USER` before fetch/build.
      yield* ranOrSettled(
        context,
        row,
        {
          kind: "hand-over",
          image: options.workerImage,
          entrypoint: ["/bin/sh", "-c"],
          command: [`chmod 0700 /work && chown ${BUILDER_USER.uid}:${BUILDER_USER.gid} /work`],
          mounts: [{ type: "volume", name: scratch, target: "/work" }],
        },
        "The build's scratch disk could not be prepared.",
      );
    }),
    cleanup: discardOnAbandon,
  });

  const opened = Effect.fn("BuildSteps.opened")(function* (row: BuildRows.Row) {
    const sealed = yield* readDb.read(credentialOf(row));
    if (Option.isNone(sealed)) return undefined;
    const secret: Redacted.Redacted<string> = yield* secrets.decryptVersion(sealed.value.version);
    const credential: FetchScript.Credential = {
      url: sealed.value.address,
      secret,
      version: sealed.value.version,
    };
    return credential;
  });

  const fetch = Steps.define(Limited, {
    run: Effect.fn("BuildSteps.fetch")(function* (context, input) {
      const found = yield* live(context, input.buildId);
      if (Option.isNone(found)) return;
      const row = found.value;
      const reach = yield* GitReach.reach(row.repository, lookup, [
        ...(options.nodeAddresses ?? []),
        ...interfaceAddresses(),
      ]);
      if ("problem" in reach) {
        return yield* fail(
          context,
          row,
          `${row.repository} could not be fetched: ${reach.problem}`,
        );
      }
      const credential = yield* opened(row);
      const network = BuildObjects.networkName(engine.installation);
      const request = FetchScript.fetchRequest(
        {
          buildId: row.id,
          repository: row.repository,
          ref: row.ref,
          context: row.context,
          dockerfile: row.dockerfile,
        },
        reach.resolve,
        options.workerImage,
        scratchOf(row.id),
        network,
        credential,
        input.limits.diskBytes,
      );
      const ran = yield* ranOrSettled(
        context,
        row,
        request,
        `${row.repository} at ${row.ref} could not be fetched.`,
      );
      if (Option.isNone(ran)) return;
      yield* logs.append(row.id, Str.split(Str.trimEnd(ran.value.logs), "\n"));
      const commit = FetchScript.commitOf(ran.value.logs);
      if (Option.isNone(commit)) {
        return yield* fail(context, row, `${row.ref} resolved to no commit.`);
      }
      yield* context.commitStepData(
        SqlClient.SqlClient.use((sql) =>
          Effect.as(sql`UPDATE builds SET commit_sha = ${commit.value} WHERE id = ${row.id}`, {
            result: undefined,
          }),
        ),
      );
    }),
    cleanup: discardOnAbandon,
  });

  const jobOf = (row: BuildRows.Row, limits: System.BuildSettings): BuildJob => ({
    buildId: row.id,
    scratchVolume: scratchOf(row.id),
    network: BuildObjects.networkName(engine.installation),
    dockerfile: row.dockerfile,
    limits,
  });

  const build = Steps.define(Limited, {
    run: Effect.fn("BuildSteps.build")(function* (context, input) {
      const found = yield* live(context, input.buildId);
      if (Option.isNone(found)) return;
      const row = found.value;
      const job = jobOf(row, input.limits);
      const ran = yield* Effect.result(
        whileCancellable(
          context,
          row,
          buildKit.run(context, job, (lines) => logs.append(row.id, lines)),
        ),
      );
      if (Result.isFailure(ran)) {
        if (ran.failure._tag === "EngineConflict" && (yield* wasCancelled(row.id))) {
          return yield* settle(context, row, {
            outcome: "cancelled",
            error: "Cancelled while it ran.",
          });
        }
        return yield* ran.failure;
      }
      const outcome = ran.success;
      if (outcome.status !== "ok") {
        return yield* failOrCancel(context, row, buildError(outcome, job));
      }
      if (outcome.imageBytes > job.limits.diskBytes)
        return yield* fail(context, row, "BuildKit reported an image larger than its disk limit.");
      yield* context.commitStepData(
        SqlClient.SqlClient.use((sql) =>
          Effect.as(
            sql`
              UPDATE builds SET image_bytes = ${outcome.imageBytes},
                manifest_digest = ${outcome.digest}
              WHERE id = ${row.id}
            `,
            { result: undefined },
          ),
        ),
      );
    }),
    cleanup: discardOnAbandon,
  });

  const IMAGE_ID = /^sha256:[0-9a-f]{64}$/u;

  /** Checks that every image-store filesystem retains at least `STORE_RESERVE` free after loading `imageBytes`. */
  const roomOf = Effect.fn("BuildSteps.roomOf")(function* (imageBytes: number) {
    if (imageStores.length === 0) {
      return Result.fail("alloco knows no image store to check: see Node › Health.");
    }
    let room = Infinity;
    for (const path of imageStores) {
      const store = yield* host.storageOf(path).pipe(Effect.option);
      if (Option.isNone(store)) {
        return Result.fail(`alloco cannot see the image store ${path}: see Node › Health.`);
      }
      const { availableBytes, totalBytes } = store.value;
      room = Math.min(room, Math.floor(availableBytes - STORE_RESERVE * totalBytes));
    }
    return room >= imageBytes
      ? Result.succeed(room)
      : Result.fail(
          `The node's image store has ${(Math.max(0, room) / GiB).toFixed(1)} GiB to spare, a tenth of it kept free; this image's archive alone is ${(imageBytes / GiB).toFixed(1)} GiB.`,
        );
  });

  const cancelRequested = Effect.fn("BuildSteps.cancelRequested")(function* (build: Ids.BuildId) {
    while ((yield* readDb.read(BuildRows.rowOf(build))).cancel_requested_at === null) {
      yield* Effect.sleep(cancelPoll);
    }
  });

  const loadDeadline = Effect.fn("BuildSteps.loadDeadline")(function* (
    context: Steps.StepContext,
    checkpoint: Steps.Checkpoint<typeof LoadDeadline.Type>,
    timeoutMinutes: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const state = yield* checkpoint.read;
    const saved = Option.filter(state, (state) => state.attempt === context.attempt);
    if (Option.isSome(saved)) return saved.value.deadline;
    const deadline = now + timeoutMinutes * 60_000;
    yield* checkpoint.write({ attempt: context.attempt, deadline });
    return deadline;
  });

  const load = Steps.define(Limited, {
    state: LoadDeadline,
    run: Effect.fn("BuildSteps.load")(function* (context, input, checkpoint) {
      const found = yield* live(context, input.buildId);
      if (Option.isNone(found)) return;
      const row = found.value;
      if (row.image_bytes === null) return yield* fail(context, row, "The build left no image.");
      const imageBytes = row.image_bytes;
      const timedOut = fail(
        context,
        row,
        `Loading the image ran past its ${input.limits.timeoutMinutes}-minute limit.`,
      );
      const now = yield* Clock.currentTimeMillis;
      const deadline = yield* loadDeadline(context, checkpoint, input.limits.timeoutMinutes);
      if (now >= deadline) return yield* timedOut;
      const room = yield* roomOf(imageBytes);
      if (Result.isFailure(room)) return yield* fail(context, row, room.failure);
      // Closing the scope aborts the HTTP upload and removes the reader; Docker discards partial loads.
      const loading = Effect.scoped(
        Effect.flatMap(
          buildKit.image({ buildId: row.id, scratchVolume: scratchOf(row.id) }, imageBytes),
          (archive) => engine.loadImage(archive),
        ),
      ).pipe(
        Effect.as({ _tag: "loaded" } as const),
        Effect.catchTags({
          BuildImageInvalid: (refused) => Effect.succeed({ _tag: "refused", refused } as const),
          EngineBadRequest: (refused) => Effect.succeed({ _tag: "refused", refused } as const),
        }),
      );
      const ended = yield* Effect.raceFirst(
        loading,
        Effect.as(cancelRequested(row.id), { _tag: "cancelled" } as const),
      ).pipe(
        Effect.timeoutOrElse({
          duration: deadline - now,
          orElse: () => Effect.succeed({ _tag: "timedOut" } as const),
        }),
      );
      switch (ended._tag) {
        case "refused":
          return yield* fail(context, row, ended.refused.message);
        case "cancelled":
          return yield* settle(context, row, {
            outcome: "cancelled",
            error: "Cancelled while its image loaded.",
          });
        case "timedOut":
          return yield* timedOut;
        case "loaded":
          break;
      }
      const image = yield* engine.inspectImage(imageTag(row.id));
      if (!IMAGE_ID.test(image.id)) {
        return yield* fail(context, row, `The engine loaded the image as ${image.id}.`);
      }
      const current = yield* live(context, row.id);
      if (Option.isNone(current)) return;
      yield* settle(context, row, { outcome: "succeeded", imageId: image.id, imageBytes });
    }),
    cleanup: discardOnAbandon,
  });

  const prune = Effect.fn("BuildSteps.prune")(function* (
    context: Steps.StepContext,
    row: BuildRows.Row,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* context.commitStepData(
      Effect.map(BuildRows.markPruned(row.project_id, now), (ids) => ({
        result: ids,
        events: Arr.map(ids, (id) => BuildRows.changed({ id, project_id: row.project_id }, now)),
      })),
    );
    const pruned = yield* readDb.read(BuildRows.pruned(row.project_id));
    yield* Effect.forEach(
      pruned,
      (id) =>
        engine.removeImage(imageTag(id)).pipe(
          Effect.catchTags({
            EngineNotFound: () => Effect.void,
            EngineConflict: (error) =>
              Effect.logWarning("built image kept: in use", id, error.detail),
          }),
        ),
      { concurrency: 1, discard: true },
    );
  });

  /** Cleans up engine objects and fails the operation via `StepRefused` if the build failed so operation state matches build state. */
  const cleanup = Steps.define(Build, {
    run: Effect.fn("BuildSteps.cleanup")(function* (context, input) {
      yield* BuildObjects.removeAll(engine, input.buildId, context.operationId);
      const found = yield* readDb.read(BuildRows.rowOf(input.buildId));
      if (found.outcome === null)
        yield* fail(context, found, "The build ended without an outcome.");
      const row = yield* readDb.read(BuildRows.rowOf(input.buildId));
      if (row.outcome !== "succeeded")
        yield* engine
          .removeImage(imageTag(row.id))
          .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
      yield* prune(context, row);
      yield* BuildObjects.sweepImages(engine, readDb);
      if (row.outcome === "failed") {
        return yield* StepRefused.make({ reason: row.error ?? "The build failed." });
      }
    }),
    cleanup: discardOnAbandon,
  });

  return BuildSteps.of({
    steps: {
      [BUILD_STEPS.prepare]: prepare,
      [BUILD_STEPS.fetch]: fetch,
      [BUILD_STEPS.build]: build,
      [BUILD_STEPS.load]: load,
      [BUILD_STEPS.cleanup]: cleanup,
    },
  });
});

export const layer = (options: Options) => Layer.effect(BuildSteps, make(options));

/** Extracts fetch and BuildKit logs from an operation record for post-restart log reads. */
export const harvestedLogs = (operation: Journal.OperationRecord) =>
  Arr.flatMap(operation.steps, (step) => {
    const worker = step.checkpoint.worker;
    const kept =
      (step.tag === BUILD_STEPS.fetch || step.tag === BUILD_STEPS.build) &&
      worker !== undefined &&
      "logs" in worker
        ? worker.logs
        : "";
    return Arr.filter(Str.split(Str.trimEnd(kept), "\n"), Str.isNonEmpty);
  });
