/**
 * Four-step build pipeline under `node:builds`: prepare -> fetch -> buildkit -> cleanup. The engine
 * loads the image while BuildKit still writes it, so no archive reaches a disk.
 * Build-level failures (bad ref, Dockerfile error, disk full, timeout, cancel) settle the `builds`
 * row so remaining steps skip to `cleanup`; only engine or journal errors pause for recovery.
 */
import { Bytes, Ids, OperationSteps, Printable, System } from "@alloco/contract";
import * as Attached from "@alloco/core/fibers/Attached.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { BuildOutput } from "@alloco/runtime/engine/BuildOutput.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import type { Pipe } from "@alloco/runtime/host/HostResults.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { StepCancelled, StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as Repeats from "#ops/OperationRepeats.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { WriteSql } from "#store/WriteSql.ts";

import type * as BuildArgs from "./BuildArgs.ts";
import { BuildDisks, type DiskFailure, holdCache, type Limit } from "./BuildDisks.ts";
import { BuildKit, type BuildJob, type BuildOutcome, imageTag } from "./BuildKit.ts";
import { BuildLogs } from "./BuildLogs.ts";
import * as BuildObjects from "./BuildObjects.ts";
import * as BuildRows from "./BuildRows.ts";
import * as FetchScript from "./FetchScript.ts";
import { RegistryAuths } from "./RegistryAuths.ts";

const BUILD_STEPS = OperationSteps.BUILD;

class ImageTooLarge extends Schema.TaggedError<ImageTooLarge>()("ImageTooLarge", {
  diskBytes: Schema.Int,
}) {
  override get message() {
    return `The built image is larger than the build's ${Bytes.format(this.diskBytes)} disk.`;
  }
}

const Build = Schema.Struct({ buildId: Ids.BuildId });
const Limited = Schema.Struct({ buildId: Ids.BuildId, limits: System.BuildSettings });
/**
 * `attempt` is the one whose cache is prepared: a rerun after a restart may find its builder
 * running on it. The image crosses a pipe once, so a rerun that finds it `arriving` cannot get it back.
 */
const BuildState = Schema.Struct({
  attempt: Schema.Int,
  image: Schema.Union([
    Schema.Literals(["expected", "arriving"]),
    Schema.Struct({ bytes: Schema.Int }),
  ]),
});

export const specs = {
  turn: StepDefinitions.spec(BUILD_STEPS.turn, Build, Schema.Never),
  prepare: StepDefinitions.spec(BUILD_STEPS.prepare, Limited, Schema.Never),
  fetch: StepDefinitions.spec(BUILD_STEPS.fetch, Limited, Schema.Never),
  build: StepDefinitions.spec(BUILD_STEPS.build, Limited, BuildState),
  cleanup: StepDefinitions.spec(BUILD_STEPS.cleanup, Build, Schema.Never),
  clearCache: StepDefinitions.spec(BUILD_STEPS.clearCache, Schema.Struct({}), Schema.Never),
};

export interface Options {
  /** Pinned alloco worker image the git fetch runs in. */
  readonly workerImage: string;
  /** Runs once a clear has emptied the build cache, so node health shows the new sizes. */
  readonly checkHealth: Effect.Effect<void>;
  readonly cancelPoll?: Duration.Input | undefined;
}

export const stepsOf = (
  buildId: Ids.BuildId,
  limits: System.BuildSettings,
): Arr.NonEmptyReadonlyArray<StepDefinitions.StepDefinition> => [
  { tag: BUILD_STEPS.prepare, input: { buildId, limits } },
  { tag: BUILD_STEPS.fetch, input: { buildId, limits } },
  { tag: BUILD_STEPS.build, input: { buildId, limits } },
  { tag: BUILD_STEPS.cleanup, input: { buildId } },
];

const IMAGE_LOST = "Alloco restarted while it received the built image. Run the build again.";
const TAIL_LINES = 6;

const tail = (logs: string) =>
  Arr.join(
    Arr.takeRight(Arr.filter(Arr.map(Str.split(logs, "\n"), Str.trim), Str.isNonEmpty), TAIL_LINES),
    "\n",
  );

const withTail = (summary: string, logs: string) => {
  const last = tail(logs);
  return last === "" ? summary : `${summary}\n${last}`;
};

/** What a build or checkout that hit `limit` ran out of. */
const outOfDisk = (what: string, limit: Limit, diskBytes: number) => {
  const disk = `${Bytes.format(diskBytes)} disk`;
  return limit === "bytes"
    ? `${what} ran out of its ${disk}.`
    : `${what} ran out of files: its ${disk} holds at most ${inodeCapOf(diskBytes)}.`;
};

type BuildEnd =
  | Exclude<BuildOutcome, { readonly status: "ok" }>
  | { readonly status: "disk_full"; readonly limit: Limit; readonly logs: string };

/** A build's `error` starts with our summary. The output of Git or the build follows it. */
const saidOf = (error: string) => {
  const [reason, ...output] = Str.split(error, "\n");
  return { reason, rest: Printable.quoted(Arr.join(output, "\n")) };
};

const buildError = (outcome: BuildEnd, job: BuildJob) => {
  switch (outcome.status) {
    case "failed":
      return withTail("The build failed.", outcome.logs);
    case "disk_full":
      return withTail(outOfDisk("The build", outcome.limit, job.limits.diskBytes), outcome.logs);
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
}): error is Extract<StepDefinitions.RunWorkerFailure, { readonly _tag: WorkerOutcomeTag }> =>
  error._tag === "WorkerFailed" ||
  error._tag === "WorkerTimedOut" ||
  error._tag === "WorkerDiskCapReached" ||
  error._tag === "WorkerVanished";

const isMaskedText = Schema.is(Masking.MaskedText);
const workerLogs = (error: StepDefinitions.RunWorkerFailure) =>
  "logs" in error && isMaskedText(error.logs) ? error.logs : Masking.EMPTY;

const HolderRow = Schema.Struct({ id: Ids.OperationId });
const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });
const NamesRow = Schema.Struct({ project: Schema.String, organisation: Schema.String });
const CredentialRow = Schema.Struct({
  address: Schema.String,
  credential_secret_version_id: Schema.NullOr(Ids.SecretVersionId),
});

const organisationOf = (project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`SELECT organisation_id FROM project WHERE id = ${project}`.pipe(
      Rows.oneOr(OrgRow, () => StepFailed.make({ reason: `project ${project} is gone` })),
      Effect.map((row) => row.organisation_id),
    ),
  );

const namesOf = (project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT p.name AS project, o.name AS organisation
      FROM project p JOIN organisation o ON o.id = p.organisation_id WHERE p.id = ${project}
    `.pipe(Rows.oneOr(NamesRow, () => StepFailed.make({ reason: `project ${project} is gone` }))),
  );

const credentialOf = (row: BuildRows.Row) =>
  row.integration_id === null
    ? Effect.succeed(
        Option.none<{ readonly address: string; readonly version: Ids.SecretVersionId }>(),
      )
    : Effect.gen(function* () {
        const sql = yield* ReadSql;
        const org = yield* organisationOf(row.project_id);
        const found = yield* sql`
          SELECT address, credential_secret_version_id FROM integration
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
  readonly steps: StepDefinitions.HandlerMap<(typeof specs)[keyof typeof specs]>;
}

export class BuildSteps extends Context.Service<BuildSteps, Shape>()("alloco/builds/BuildSteps") {}

const make = Effect.fn("BuildSteps.make")(function* (options: Options) {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const buildKit = yield* BuildKit;
  const logs = yield* BuildLogs;
  const output = yield* BuildOutput;
  const commits = yield* CommitCoordinator;
  const disks = yield* BuildDisks;
  const registries = yield* RegistryAuths;
  const cancelPoll = options.cancelPoll ?? "250 millis";

  const whileCancellable = <A, E, R>(
    context: StepDefinitions.StepContext,
    row: BuildRows.Row,
    effect: Effect.Effect<A, E, R>,
  ) =>
    effect.pipe(
      Attached.alongside(
        // Polled for as long as the step runs, up to hours: an untraced read, so the polls add
        // nothing but noise.
        readDb.read(BuildRows.rowOf(row.id)).pipe(
          Effect.withTracerEnabled(false),
          Effect.flatMap((current) =>
            current.cancel_requested_at === null
              ? Effect.void
              : BuildObjects.stopWorkers(engine, context.operationId),
          ),
          Effect.ignore,
          Effect.andThen(Effect.sleep(cancelPoll)),
          Loops.forever,
        ),
      ),
    );

  const openOutput = (row: BuildRows.Row) =>
    readDb.read(namesOf(row.project_id)).pipe(
      Effect.flatMap((names) =>
        output.open({
          id: row.id,
          ...names,
          firstLine: Masking.ownText(`Build ${row.id} of ${row.repository} at ${row.ref}`),
        }),
      ),
      Effect.catch((error) => Effect.logWarning("log shippers may miss a build's output", error)),
    );

  const say = (row: BuildRows.Row, lines: ReadonlyArray<Masking.MaskedText>) =>
    Effect.andThen(logs.append(row.id, lines), output.append(row.id, lines));

  const settle = (
    context: StepDefinitions.StepContext,
    row: BuildRows.Row,
    ended: BuildRows.Outcome,
  ) =>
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

  const fail = (context: StepDefinitions.StepContext, row: BuildRows.Row, error: string) =>
    settle(context, row, { outcome: "failed", error });

  const wasCancelled = (build: Ids.BuildId) =>
    Effect.map(
      readDb.read(BuildRows.rowOf(build)),
      (current) => current.cancel_requested_at !== null,
    );

  const failOrCancel = Effect.fn("BuildSteps.failOrCancel")(function* (
    context: StepDefinitions.StepContext,
    row: BuildRows.Row,
    error: string,
  ) {
    return (yield* wasCancelled(row.id))
      ? yield* settle(context, row, { outcome: "cancelled", error: "Cancelled while it ran." })
      : yield* fail(context, row, error);
  });

  const live = Effect.fn("BuildSteps.live")(function* (
    context: StepDefinitions.StepContext,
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

  /**
   * Runs a worker and settles worker-level failures on the `builds` row instead of failing the step;
   * `outOfDisk` names a failure the kernel held at a disk cap.
   */
  const ranOrSettled = Effect.fn("BuildSteps.ranOrSettled")(function* (
    context: StepDefinitions.StepContext,
    row: BuildRows.Row,
    request: StepDefinitions.StepWorkerRequest,
    summary: string,
    outOfDisk: Effect.Effect<string | undefined, DiskFailure>,
  ) {
    if (yield* wasCancelled(row.id)) {
      yield* settle(context, row, { outcome: "cancelled", error: "Cancelled before it finished." });
      return Option.none();
    }
    const ran = yield* Effect.result(whileCancellable(context, row, context.runWorker(request)));
    if (Result.isSuccess(ran)) return Option.some(ran.success);
    yield* output.append(row.id, Masking.splitLines(workerLogs(ran.failure)));
    if (!isWorkerOutcome(ran.failure)) {
      if (ran.failure._tag === "EngineConflict" && (yield* wasCancelled(row.id))) {
        yield* settle(context, row, { outcome: "cancelled", error: "Cancelled while it ran." });
        return Option.none();
      }
      return yield* ran.failure;
    }
    const full =
      ran.failure._tag === "WorkerFailed" || ran.failure._tag === "WorkerDiskCapReached"
        ? yield* outOfDisk
        : undefined;
    const reason =
      full ??
      (ran.failure._tag === "WorkerTimedOut" ? `${summary} It ran past its time limit.` : summary);
    yield* failOrCancel(context, row, withTail(reason, workerLogs(ran.failure)));
    return Option.none();
  });

  const admitted = (
    context: StepDefinitions.StepContext,
    row: BuildRows.Row,
    limits: System.BuildSettings,
  ) =>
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
              ? { outcome: "cancelled", error: "Cancelled before it finished." }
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

  /** Removes build containers, scratch, and discardable image only on confirmed `abandon` (retries still need scratch). */
  const discardOnAbandon = (context: StepDefinitions.CleanupContext) =>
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
                  Effect.andThen(BuildObjects.removeAll(engine, context.operationId)),
                  Effect.andThen(disks.removeScratch(row.id)),
                  Effect.andThen(discardImage(row.id)),
                ),
              { concurrency: 1, discard: true },
            ),
          ),
        );

  /** Waits for the node's build slot, unless the build is called off before it has one. */
  const turn = StepDefinitions.define(specs.turn, {
    run: Effect.fn("BuildSteps.turn")(function* (context, { buildId }) {
      const wanted = Effect.flatMap(BuildRows.rowOf(buildId), (row) =>
        row.outcome === null && row.cancel_requested_at === null
          ? Effect.void
          : Effect.fail(StepCancelled.make(saidOf(row.error ?? "Cancelled before it started."))),
      );
      yield* Locks.waitFor(context, Locks.nodeBuildsLock, wanted, cancelPoll).pipe(
        Effect.provideService(ReadDb, readDb),
      );
    }),
    cleanupContext: discardOnAbandon,
  });

  const prepare = StepDefinitions.define(specs.prepare, {
    run: Effect.fn("BuildSteps.prepare")(function* (context, input) {
      const found = yield* live(context, input.buildId);
      if (Option.isNone(found)) return;
      const row = found.value;
      if (!(yield* admitted(context, row, input.limits))) return;
      yield* BuildObjects.ensureNetwork(engine);
      yield* disks.prepareScratch(row.id, input.limits.diskBytes);
    }),
    cleanupContext: discardOnAbandon,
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

  const fetch = StepDefinitions.define(specs.fetch, {
    run: Effect.fn("BuildSteps.fetch")(function* (context, input) {
      const found = yield* live(context, input.buildId);
      if (Option.isNone(found)) return;
      const row = found.value;
      yield* openOutput(row);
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
        options.workerImage,
        disks.scratchOf(row.id),
        network,
        credential,
      );
      const ran = yield* ranOrSettled(
        context,
        row,
        request,
        `${row.repository} at ${row.ref} could not be fetched.`,
        Effect.map(disks.scratchFull(row.id), (limit) =>
          limit === undefined
            ? undefined
            : outOfDisk("The checkout", limit, input.limits.diskBytes),
        ),
      );
      if (Option.isNone(ran)) return;
      yield* say(row, Masking.splitLines(ran.value.logs));
      const commit = FetchScript.commitOf(ran.value.logs);
      if (Option.isNone(commit)) {
        return yield* fail(context, row, `${row.ref} resolved to no commit.`);
      }
      yield* context.commitStepData(
        WriteSql.use((sql) =>
          sql`UPDATE build SET commit_sha = ${commit.value} WHERE id = ${row.id}`.pipe(
            // The same request asks for a commit pushed since, so it is no repeat of this one.
            Effect.andThen(Repeats.forget(context.operationId)),
            Effect.as({ result: undefined }),
          ),
        ),
      );
    }),
    cleanupContext: discardOnAbandon,
  });

  /**
   * Checks whether a failed build hit a disk cap via kernel usage or, if BuildKit already unlinked
   * the failed step's snapshot, via `sawOutOfSpace`. Drops a full cache so the next build starts
   * cold; otherwise trims (killed builders never ran their exit trap).
   */
  const endOf = Effect.fn("BuildSteps.endOf")(function* (
    row: BuildRows.Row,
    job: BuildJob,
    outcome: Exclude<BuildOutcome, { readonly status: "ok" }>,
  ) {
    const failedItself = outcome.status === "failed" && !(yield* wasCancelled(row.id));
    if (!failedItself) {
      yield* disks.trimCache(row.project_id, job.limits.diskBytes);
      return outcome;
    }
    const cacheHit = yield* disks.cacheFull(row.project_id);
    const scratchHit = cacheHit === undefined ? yield* disks.scratchFull(row.id) : undefined;
    const unlinked =
      cacheHit === undefined && scratchHit === undefined && outcome.sawOutOfSpace === true
        ? ("bytes" as const)
        : undefined;
    const cache = cacheHit ?? unlinked;
    yield* cache === undefined
      ? disks.trimCache(row.project_id, job.limits.diskBytes)
      : disks.dropCache(row.project_id);
    const limit = cache ?? scratchHit;
    return limit === undefined
      ? outcome
      : ({ status: "disk_full", limit, logs: outcome.logs } satisfies BuildEnd);
  });

  const openedArgs = Effect.fn("BuildSteps.openedArgs")(function* (row: BuildRows.Row) {
    const rows = yield* readDb.read(BuildRows.argRows(row.id));
    return yield* Effect.forEach(
      rows,
      (arg) => {
        const version = arg.secret_version_id;
        return version === null
          ? Effect.succeed<BuildArgs.Opened>({ name: arg.name, plain: arg.value ?? "" })
          : Effect.map(secrets.decryptVersion(version), (secret): BuildArgs.Opened => ({
              name: arg.name,
              secret,
              version,
            }));
      },
      { concurrency: 1 },
    );
  });

  const jobOf = Effect.fn("BuildSteps.jobOf")(function* (
    row: BuildRows.Row,
    limits: System.BuildSettings,
  ) {
    const args = yield* openedArgs(row);
    const job: BuildJob = {
      buildId: row.id,
      scratch: disks.scratchOf(row.id),
      cache: disks.cacheOf(row.project_id),
      pipe: disks.pipeOf(row.id),
      network: BuildObjects.networkName(engine.installation),
      context: row.context,
      dockerfile: row.dockerfile,
      limits,
      args,
      registries: yield* registries.authsFor(row.project_id),
    };
    return job;
  });

  type Received =
    | { readonly _tag: "loaded"; readonly imageId: string; readonly bytes: number }
    | { readonly _tag: "refused"; readonly detail: string };

  /**
   * Loads the image from the build's pipe while BuildKit writes it. A refusal stops the builder, so
   * `refusal` has the reason before the builder ends.
   */
  const receive = (
    context: StepDefinitions.StepContext,
    job: BuildJob,
    bytes: Pipe["bytes"],
    checkpoint: StepDefinitions.Checkpoint<typeof BuildState.Type>,
    refusal: Ref.Ref<string | undefined>,
    isResumed: boolean,
  ) => {
    let received = 0;
    const archive = bytes.pipe(
      Stream.onFirst(() => checkpoint.write({ attempt: context.attempt, image: "arriving" })),
      Stream.tap((chunk) => {
        received += chunk.length;
        return received > job.limits.diskBytes
          ? ImageTooLarge.make({ diskBytes: job.limits.diskBytes })
          : Effect.void;
      }),
    );
    // The engine's and the host's details name host paths: they are the operator's, not the tenant's.
    const refused = (detail: string, cause: string) =>
      Effect.as(Effect.logError(detail, cause).pipe(Effect.annotateLogs({ build: job.buildId })), {
        _tag: "refused",
        detail,
      } satisfies Received);
    // A small image fits in the pipe, and is lost with it when its builder ended meanwhile.
    const engineRefused = (error: { readonly detail: string }) =>
      refused(
        isResumed && received === 0 ? IMAGE_LOST : "The engine could not load the built image.",
        error.detail,
      );
    const stopBuilder = BuildObjects.stopWorkers(engine, context.operationId);
    return engine.loadImage(imageTag(job.buildId), archive).pipe(
      Effect.map((image): Received => ({ _tag: "loaded", imageId: image.id, bytes: received })),
      Effect.catchTags({
        ImageTooLarge: (error) =>
          Effect.succeed<Received>({ _tag: "refused", detail: error.message }),
        HostFsError: (error) => refused("The built image could not be read.", error.detail),
        EngineBadRequest: engineRefused,
        EngineError: engineRefused,
      }),
      Effect.tapError(() => stopBuilder),
      Effect.tap((ended) =>
        ended._tag === "refused"
          ? Effect.andThen(Ref.set(refusal, ended.detail), stopBuilder)
          : Effect.void,
      ),
    );
  };

  const cancelRequested = Effect.fn("BuildSteps.cancelRequested")(function* (build: Ids.BuildId) {
    // Polled for as long as the load runs: untraced, like the build's own cancel poll.
    const read = readDb.read(BuildRows.rowOf(build)).pipe(Effect.withTracerEnabled(false));
    while ((yield* read).cancel_requested_at === null) {
      yield* Effect.sleep(cancelPoll);
    }
  });

  const succeeded = Effect.fn("BuildSteps.succeeded")(function* (
    context: StepDefinitions.StepContext,
    row: BuildRows.Row,
    digest: string,
    imageBytes: number,
  ) {
    yield* context.commitStepData(
      WriteSql.use((sql) =>
        Effect.as(
          sql`
            UPDATE build SET image_bytes = ${imageBytes}, manifest_digest = ${digest}
            WHERE id = ${row.id}
          `,
          { result: undefined },
        ),
      ),
    );
    const current = yield* live(context, row.id);
    if (Option.isNone(current)) return;
    yield* settle(context, row, { outcome: "succeeded", imageId: digest, imageBytes });
  });

  const build = StepDefinitions.define(specs.build, {
    run: Effect.fn("BuildSteps.build")(function* (context, input, checkpoint) {
      const found = yield* live(context, input.buildId);
      if (Option.isNone(found)) return;
      const row = found.value;
      const kept = yield* checkpoint.read;
      const saved = Option.filter(kept, (state) => state.attempt === context.attempt);
      const image = Option.match(saved, {
        onNone: () => "expected" as const,
        onSome: (state) => state.image,
      });
      const { attempt } = context;
      const { diskBytes, timeoutMinutes } = input.limits;
      if (image === "arriving") {
        yield* BuildObjects.stopWorkers(engine, context.operationId);
        yield* disks.trimCache(row.project_id, diskBytes);
        return yield* failOrCancel(context, row, IMAGE_LOST);
      }
      yield* openOutput(row);
      const job = yield* jobOf(row, input.limits);
      if (Option.isNone(saved)) {
        const hold = yield* readDb.read(holdCache(row, context));
        yield* disks.prepareCache(hold, diskBytes);
        yield* checkpoint.write({ attempt, image: "expected" });
      }

      const sealed = Arr.flatMap(job.args, (arg) =>
        "secret" in arg ? [{ name: arg.name, value: Redacted.value(arg.secret) }] : [],
      );
      const gapOf = Masking.gapsIn(Arr.map(sealed, ({ value }) => value));
      for (const [gap, why] of [
        ["short", "Not masked in this output, as too short or simple"],
        ["long", "Not masked in every form in this output, as too long"],
      ] as const) {
        const names = Arr.map(
          Arr.filter(sealed, ({ value }) => gapOf(value) === gap),
          ({ name }) => name,
        );
        if (names.length > 0)
          yield* say(row, [Masking.ownText(`${why}: ${Arr.join(names, ", ")}`)]);
      }

      /** Runs the builder to its end; none when that ended the build. */
      const built = Effect.fn("BuildSteps.built")(function* (
        refusal: Effect.Effect<string | undefined>,
      ) {
        const ran = yield* Effect.result(
          whileCancellable(
            context,
            row,
            buildKit.run(context, job, (lines) => say(row, lines)),
          ),
        );
        if (Result.isFailure(ran)) {
          if (ran.failure._tag !== "EngineConflict" || !(yield* wasCancelled(row.id))) {
            return yield* ran.failure;
          }
          yield* disks.trimCache(row.project_id, diskBytes);
          yield* settle(context, row, { outcome: "cancelled", error: "Cancelled while it ran." });
          return Option.none();
        }
        const outcome = ran.success;
        if (outcome.status === "ok") return Option.some(outcome.digest);
        // The cache is settled before the build is: a retry after a crash finds the build open.
        const ended = yield* endOf(row, job, outcome);
        yield* failOrCancel(context, row, (yield* refusal) ?? buildError(ended, job));
        return Option.none();
      });

      if (image !== "expected") {
        const digest = yield* built(Effect.undefined);
        if (Option.isNone(digest)) return;
        return yield* succeeded(context, row, digest.value, image.bytes);
      }

      const pipe = yield* disks.openPipe(row.id);
      const refusal = yield* Ref.make<string | undefined>(undefined);
      yield* Attached.during(
        receive(context, job, pipe.bytes, checkpoint, refusal, Option.isSome(saved)),
        Effect.fnUntraced(function* (receiving) {
          const digest = yield* built(Ref.get(refusal));
          if (Option.isNone(digest)) return;
          yield* pipe.end;
          const ended = yield* Effect.raceFirst(
            Fiber.join(receiving),
            Effect.as(cancelRequested(row.id), { _tag: "cancelled" } as const),
          ).pipe(Effect.timeoutOption(Duration.minutes(timeoutMinutes)));
          if (Option.isNone(ended)) {
            return yield* fail(
              context,
              row,
              `Loading the image ran past its ${timeoutMinutes}-minute limit.`,
            );
          }
          switch (ended.value._tag) {
            case "refused":
              return yield* fail(context, row, ended.value.detail);
            case "cancelled":
              return yield* settle(context, row, {
                outcome: "cancelled",
                error: "Cancelled while its image loaded.",
              });
            case "loaded":
              break;
          }
          const { imageId, bytes } = ended.value;
          if (imageId !== digest.value) {
            return yield* fail(
              context,
              row,
              `BuildKit exported ${digest.value}, and the engine loaded ${imageId}.`,
            );
          }
          yield* checkpoint.write({ attempt, image: { bytes } });
          yield* succeeded(context, row, digest.value, bytes);
        }),
      );
    }, Effect.scoped),
    cleanupContext: discardOnAbandon,
  });

  const prune = Effect.fn("BuildSteps.prune")(function* (
    context: StepDefinitions.StepContext,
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
  const cleanup = StepDefinitions.define(specs.cleanup, {
    run: Effect.fn("BuildSteps.cleanup")(function* (context, input) {
      yield* BuildObjects.removeAll(engine, context.operationId);
      yield* disks.removeScratch(input.buildId);
      const found = yield* readDb.read(BuildRows.rowOf(input.buildId));
      if (found.outcome === null)
        yield* fail(context, found, "The build ended without an outcome.");
      const row = yield* readDb.read(BuildRows.rowOf(input.buildId));
      if (row.outcome !== "succeeded")
        yield* engine
          .removeImage(imageTag(row.id))
          .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
      const reason = row.error === null ? "" : `: ${row.error.split("\n")[0] ?? ""}`;
      yield* output.append(row.id, [
        Masking.ownText(`Build ${row.id} ${row.outcome ?? "ended"}${reason}`),
      ]);
      yield* prune(context, row);
      yield* BuildObjects.sweepImages(engine, readDb);
      if (row.outcome === "failed") {
        return yield* StepRefused.make(saidOf(row.error ?? "The build failed."));
      }
    }),
    cleanupContext: discardOnAbandon,
  });

  /** Nothing ends an operation that needs attention, so a clear does not wait for one. */
  const cacheComesFree = ReadSql.use((sql) =>
    sql`
      SELECT o.id FROM operation_lock l JOIN operation o ON o.id = l.operation_id
      WHERE l.resource_key = ${Locks.nodeBuildsLock} AND o.state = 'needs_attention'
    `.pipe(Rows.oneOption(HolderRow)),
  ).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: ({ id }) =>
          StepFailed.make({
            reason: `Operation ${id} needs attention and keeps the build cache. Retry or abandon it, then clear the cache again.`,
          }),
      }),
    ),
  );

  const clearCache = StepDefinitions.define(specs.clearCache, {
    run: Effect.fn("BuildSteps.clearCache")(function* (context) {
      yield* Locks.waitFor(context, Locks.nodeBuildsLock, cacheComesFree, cancelPoll).pipe(
        Effect.provideService(ReadDb, readDb),
      );
      yield* disks.clearCaches;
      yield* options.checkHealth;
    }),
  });

  return BuildSteps.of({
    steps: {
      [BUILD_STEPS.turn]: turn,
      [BUILD_STEPS.prepare]: prepare,
      [BUILD_STEPS.fetch]: fetch,
      [BUILD_STEPS.build]: build,
      [BUILD_STEPS.cleanup]: cleanup,
      [BUILD_STEPS.clearCache]: clearCache,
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
