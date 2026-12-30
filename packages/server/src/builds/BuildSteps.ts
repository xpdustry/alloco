/**
 * A build's steps, run under the node's one build slot. A step that cannot go on fails, which ends
 * the operation, and `discard` then ends the build with the same words.
 */
import { Bytes, Ids, OperationSteps, Printable, System } from "@alloco/contract";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { BuildOutput } from "@alloco/runtime/engine/BuildOutput.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import type { Pipe } from "@alloco/runtime/host/HostResults.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Registries } from "#catalog/Registries.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { StepCancelled, StepRefused } from "#ops/OperationErrors.ts";
import { failureOf } from "#ops/OperationRunner.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { BuildDisks } from "./BuildDisks.ts";
import { type BuildArg, BuildKit, imageTag, tailOf } from "./BuildKit.ts";
import { BuildLogs } from "./BuildLogs.ts";
import * as BuildObjects from "./BuildObjects.ts";
import * as BuildRows from "./BuildRows.ts";
import * as GitFetch from "./GitFetch.ts";

const BUILD_STEPS = OperationSteps.BUILD;

const Build = Schema.Struct({ buildId: Ids.BuildId });
const Limited = Schema.Struct({ buildId: Ids.BuildId, limits: System.BuildSettings });
/** The attempt that prepared the cache, and whether its builder's image began to arrive. */
const Started = Schema.Struct({
  attempt: Schema.Int,
  image: Schema.Literals(["expected", "arriving"]),
});

export const specs = {
  turn: StepDefinitions.spec(BUILD_STEPS.turn, Build, Schema.Never),
  prepare: StepDefinitions.spec(BUILD_STEPS.prepare, Limited, Schema.Never),
  fetch: StepDefinitions.spec(BUILD_STEPS.fetch, Limited, Schema.Never),
  build: StepDefinitions.spec(BUILD_STEPS.build, Limited, Started),
  cleanup: StepDefinitions.spec(BUILD_STEPS.cleanup, Build, Schema.Never),
  clearCache: StepDefinitions.spec(BUILD_STEPS.clearCache, Schema.Struct({}), Schema.Never),
};

export interface Options {
  /** Pinned alloco worker image the git fetch runs in. */
  readonly workerImage: string;
  /** Runs once a clear has emptied the build cache, so node health shows the new sizes. */
  readonly checkHealth: Effect.Effect<void>;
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

const CANCELLED = "Cancelled before it finished.";
const CANCEL_POLL = Duration.millis(250);
/** What loading the image may take past the builder's own time limit. */
const LOADING_MINUTES = 5;

const refused = (reason: string, logs = "") =>
  StepRefused.make({ reason, rest: Printable.quoted(Arr.join(tailOf(logs), "\n")) });

const OUT_OF_SPACE = /\b(?:no space left on device|disk quota exceeded)\b/iu;

const ranOutOfSpace = (error: StepDefinitions.RunWorkerFailure) =>
  "logs" in error && OUT_OF_SPACE.test(error.logs);

/** Refuses the build over how its worker ended. What the engine did fails the step as it is. */
const explained =
  (what: string, failed: string, { diskBytes }: System.BuildSettings) =>
  (error: StepDefinitions.RunWorkerFailure) => {
    if (error._tag === "WorkerFailed") {
      // The kernel says the same of both, and BuildKit may free the files before they are counted.
      const files = Bytes.inodeCapOf(diskBytes).toLocaleString("en");
      const disk = `${what} ran out of its ${Bytes.format(diskBytes)} disk, which holds at most ${files} files.`;
      return refused(ranOutOfSpace(error) ? disk : failed, error.logs);
    }
    if (error._tag === "WorkerTimedOut") {
      return refused(`${what} ran past its time limit.`, error.logs);
    }
    return error._tag === "WorkerVanished"
      ? refused(`${what} stopped: its container was removed.`)
      : error;
  };

const budgetDetail = ({ resource, requested, available }: BudgetExceeded) =>
  resource === "cpu"
    ? `The organisation has ${available} millicores of CPU left, and a build takes ${requested}.`
    : `The organisation has ${Bytes.format(available)} of memory left, and a build takes ${Bytes.format(requested)}.`;

type BudgetExceeded = Extract<
  Effect.Error<ReturnType<typeof BudgetUsage.admitWork>>,
  { readonly _tag: "BudgetExceeded" }
>;

const OwnerRow = Schema.Struct({ organisationId: Ids.OrgId });
const ownerOf = (project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT organisation_id AS "organisationId" FROM project WHERE id = ${project}
    `.pipe(Rows.one(OwnerRow)),
  );

const NamesRow = Schema.Struct({ organisation: Schema.String, project: Schema.String });
const namesOf = (project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT o.name AS organisation, p.name AS project
      FROM project p JOIN organisation o ON o.id = p.organisation_id WHERE p.id = ${project}
    `.pipe(Rows.one(NamesRow)),
  );

const CredentialRow = Schema.Struct({ url: Schema.String, version: Ids.SecretVersionId });
const credentialOf = (row: BuildRows.Row) =>
  ReadSql.use((sql) =>
    sql`
      SELECT i.address AS url, i.credential_secret_version_id AS version
      FROM integration i JOIN project p ON p.organisation_id = i.organisation_id
      WHERE i.id = ${row.integrationId} AND p.id = ${row.projectId} AND i.kind = 'git'
        AND i.credential_secret_version_id IS NOT NULL
    `.pipe(Rows.oneOption(CredentialRow)),
  );

const wanted = (row: BuildRows.Row) =>
  BuildRows.isOver(row) || row.cancelRequestedAt !== null
    ? Effect.fail(StepCancelled.make({ reason: row.error ?? CANCELLED }))
    : Effect.void;

const make = Effect.fn("BuildSteps.make")(function* (options: Options) {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const buildKit = yield* BuildKit;
  const logs = yield* BuildLogs;
  const output = yield* BuildOutput;
  const commits = yield* CommitCoordinator;
  const disks = yield* BuildDisks;
  const registries = yield* Registries;
  const network = BuildObjects.networkName(engine.installation);

  const sweepImages = Effect.catch(BuildObjects.sweepImages(engine, readDb), (error) =>
    Effect.logWarning("built images nobody needs were kept", error),
  );

  const say = (build: Ids.BuildId, lines: ReadonlyArray<Masking.MaskedText>) =>
    Effect.andThen(logs.append(build, lines), output.append(build, lines));

  const finish = (row: BuildRows.Row, end: Parameters<typeof BuildRows.finish>[1]) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => BuildRows.finish(row, end, now)),
      Effect.map((events) => ({ result: events.length > 0, events })),
    );

  /** Ends the build as its operation ended, and removes what it left. */
  const discard = Effect.fn("BuildSteps.discard")(function* (
    context: StepDefinitions.CleanupContext,
  ) {
    if (context.reason !== "abandon") return;
    const [row] = yield* readDb.read(BuildRows.selectRows({ operation: context.operationId }));
    if (row === undefined) return;
    const operation = yield* readDb.read(Journal.readOperation(context.operationId));
    const failure = Option.flatMapNullishOr(operation, failureOf);
    const end =
      Option.isSome(failure) && row.cancelRequestedAt === null
        ? ({ outcome: "failed", error: failure.value } as const)
        : ({ outcome: "cancelled", error: CANCELLED } as const);
    if (yield* commits.commit(finish(row, end))) {
      const [reason = ""] = end.error.split("\n");
      yield* output.append(row.id, [Masking.ownText(`Build ${row.id} ${end.outcome}: ${reason}`)]);
    }
    yield* disks.removeScratch(row.id);
    yield* sweepImages;
  });

  const calledOff = (build: Ids.BuildId) =>
    readDb.read(BuildRows.rowOf(build)).pipe(
      Effect.map((row) => row.cancelRequestedAt !== null),
      Effect.orElseSucceed(() => false),
      Effect.withTracerEnabled(false),
      Loops.repeat({
        until: (asked: boolean) => asked,
        schedule: Schedule.spaced(CANCEL_POLL),
      }),
      Effect.andThen(StepCancelled.make({ reason: CANCELLED })),
    );

  /** Runs `step` for a build that still has to succeed, until someone cancels it. */
  const unlessCancelled = Effect.fnUntraced(function* <E extends StepDefinitions.StepError>(
    context: StepDefinitions.StepContext,
    { buildId, limits }: { readonly buildId: Ids.BuildId; readonly limits: System.BuildSettings },
    step: (row: BuildRows.Row) => Effect.Effect<void, E>,
  ) {
    const row = yield* readDb.read(BuildRows.rowOf(buildId));
    if (row.state === "succeeded") return;
    yield* wanted(row);
    yield* Effect.raceFirst(step(row), calledOff(buildId)).pipe(
      // Killed here, as the operation would give it time to stop.
      Effect.tapError((error) =>
        error._tag === "StepCancelled"
          ? Effect.andThen(
              context.discardWorker,
              Effect.ignore(disks.dropUntrimmed(row.projectId, limits.diskBytes)),
            )
          : Effect.void,
      ),
    );
  });

  const turn = StepDefinitions.define(specs.turn, {
    run: (context, { buildId }) =>
      Locks.waitFor(
        context,
        [Locks.nodeBuildsLock],
        Effect.flatMap(BuildRows.rowOf(buildId), wanted),
        CANCEL_POLL,
      ).pipe(Effect.provideService(ReadDb, readDb)),
    cleanupContext: discard,
  });

  const prepare = StepDefinitions.define(specs.prepare, {
    run: (context, { buildId, limits }) =>
      unlessCancelled(
        context,
        { buildId, limits },
        Effect.fn("BuildSteps.prepare")(function* (row) {
          const { cpuMillis, memoryBytes, diskBytes } = limits;
          yield* readDb
            .read(
              Effect.flatMap(ownerOf(row.projectId), ({ organisationId }) =>
                BudgetUsage.admitWork(organisationId, { cpuMillis, memoryBytes }),
              ),
            )
            .pipe(Effect.catchTags({ BudgetExceeded: (error) => refused(budgetDetail(error)) }));
          yield* BuildObjects.ensureNetwork(engine);
          yield* disks.prepareScratch(row.id, diskBytes);
        }),
      ),
    cleanupContext: discard,
  });

  const fetch = StepDefinitions.define(specs.fetch, {
    run: (context, { buildId, limits }) =>
      unlessCancelled(
        context,
        { buildId, limits },
        Effect.fn("BuildSteps.fetch")(function* (row) {
          const { id, ref, repository } = row;
          const names = yield* readDb.read(namesOf(row.projectId));
          if (repository === null || ref === null) {
            yield* output.open({ id, ...names }, Masking.ownText(`Build ${id} of a Dockerfile`));
            return;
          }
          yield* output.open(
            { id, ...names },
            Masking.ownText(`Build ${id} of ${repository} at ${ref}`),
          );
          const sealed = yield* readDb.read(credentialOf(row));
          const credential = Option.isNone(sealed)
            ? undefined
            : { ...sealed.value, secret: yield* secrets.decryptVersion(sealed.value.version) };
          const scratch = disks.scratchOf(row.id);
          const ran = yield* context
            .runWorker(
              GitFetch.fetchRequest(
                { ...row, repository, ref },
                options.workerImage,
                scratch,
                network,
                credential,
              ),
            )
            .pipe(
              Effect.tapError((error) =>
                "logs" in error ? say(row.id, Masking.splitLines(error.logs)) : Effect.void,
              ),
              Effect.mapError(
                explained("The checkout", `${repository} at ${ref} could not be fetched.`, limits),
              ),
            );
          yield* say(row.id, Masking.splitLines(ran.logs));
          const commit = GitFetch.commitOf(ran.logs);
          if (Option.isNone(commit)) return yield* refused(`${ref} resolved to no commit.`);
          yield* context.commitStepData(
            WriteSql.use((sql) =>
              sql`UPDATE build SET commit_sha = ${commit.value} WHERE id = ${row.id}`.pipe(
                // The same request asks for a commit pushed since, so it is no repeat of this one.
                Effect.andThen(Journal.forgetRequest(context.operationId)),
                Effect.as({ result: undefined }),
              ),
            ),
          );
        }),
      ),
    cleanupContext: discard,
  });

  const argsOf = Effect.fn("BuildSteps.argsOf")(function* (build: Ids.BuildId) {
    const rows = yield* readDb.read(BuildRows.argRows(build));
    return yield* Effect.forEach(
      rows,
      ({
        name,
        value,
        secret_version_id: version,
      }): Effect.Effect<BuildArg, Effect.Error<ReturnType<typeof secrets.decryptVersion>>> =>
        version === null
          ? Effect.succeed({ name, plain: value ?? "" })
          : Effect.map(secrets.decryptVersion(version), (secret) => ({ name, secret, version })),
      { concurrency: 1 },
    );
  });

  /** The arguments whose secrets the build's output can show. */
  const unmasked = (args: ReadonlyArray<BuildArg>) => {
    const sealed = Arr.flatMap(args, (arg) =>
      "secret" in arg ? [{ name: arg.name, value: Redacted.value(arg.secret) }] : [],
    );
    const gapOf = Masking.gapsIn(Arr.map(sealed, ({ value }) => value));
    const shown = Arr.filter(sealed, ({ value }) => gapOf(value) !== undefined);
    const names = Arr.join(
      Arr.map(shown, ({ name }) => name),
      ", ",
    );
    return names === ""
      ? []
      : [
          Masking.ownText(
            `Not masked in this output, as too short or simple, or too long: ${names}`,
          ),
        ];
  };

  /** Loads the image while BuildKit still writes it, so no archive reaches a disk. */
  const load = Effect.fn("BuildSteps.load")(function* (
    build: Ids.BuildId,
    bytes: Pipe["bytes"],
    diskBytes: number,
    onFirst: ReturnType<StepDefinitions.Checkpoint<typeof Started.Type>["write"]>,
  ) {
    let imageBytes = 0;
    const archive = bytes.pipe(
      Stream.onFirst(() => onFirst),
      Stream.tap((chunk) => {
        imageBytes += chunk.length;
        return imageBytes > diskBytes
          ? refused(`The built image is larger than the build's ${Bytes.format(diskBytes)} disk.`)
          : Effect.void;
      }),
    );
    // The engine's words name host paths: they are the operator's, not the tenant's.
    const unloadable = (error: { readonly detail: string }) =>
      Effect.andThen(
        Effect.logError("a built image was not loaded", build, error.detail),
        refused("The engine could not load the built image."),
      );
    const { id: imageId } = yield* engine.loadImage(imageTag(build), archive).pipe(
      Effect.catchTags({
        HostFsError: unloadable,
        EngineBadRequest: unloadable,
        EngineError: unloadable,
      }),
    );
    return { imageId, imageBytes };
  });

  const build = StepDefinitions.define(specs.build, {
    run: (context, { buildId, limits }, checkpoint) =>
      unlessCancelled(
        context,
        { buildId, limits },
        Effect.fn("BuildSteps.build")(function* (row) {
          const { attempt } = context;
          const saved = yield* checkpoint.read;
          const isResumed = Option.exists(saved, (started) => started.attempt === attempt);
          if (!isResumed) {
            yield* disks.prepareCache(row.projectId, limits.diskBytes);
            yield* checkpoint.write({ attempt, image: "expected" });
          } else if (Option.exists(saved, ({ image }) => image === "arriving")) {
            // The pipe hands each byte over once.
            return yield* refused("Alloco restarted while the image arrived. Run the build again.");
          }
          const args = yield* argsOf(row.id);
          yield* say(row.id, unmasked(args));
          const pipe = yield* disks.openPipe(row.id);
          const job = {
            buildId: row.id,
            scratch: disks.scratchOf(row.id),
            cache: disks.cacheOf(row.projectId),
            pipe: disks.pipeOf(row.id),
            network,
            context: row.context,
            dockerfile: row.dockerfile,
            dockerfileContent: row.dockerfileContent,
            limits,
            args,
            registries: yield* registries.authsFor(row.projectId),
          };
          const built = buildKit
            .run(context, job, (lines) => say(row.id, lines))
            .pipe(
              Effect.tapError((error) => {
                if (ranOutOfSpace(error)) return Effect.ignore(disks.dropCache(row.projectId));
                return error._tag === "WorkerTimedOut"
                  ? Effect.ignore(disks.dropUntrimmed(row.projectId, limits.diskBytes))
                  : Effect.void;
              }),
              Effect.mapError(explained("The build", "The build failed.", limits)),
              Effect.andThen(pipe.end),
            );
          const [image] = yield* Effect.all(
            [
              load(
                row.id,
                pipe.bytes,
                limits.diskBytes,
                checkpoint.write({ attempt, image: "arriving" }),
              ),
              built,
            ],
            {
              concurrency: 2,
            },
          ).pipe(
            Effect.timeoutOrElse({
              duration: Duration.minutes(limits.timeoutMinutes + LOADING_MINUTES),
              orElse: () => refused("Loading the built image ran past the build's time limit."),
            }),
          );
          const isKept = yield* context.commitStepData(
            finish(row, { outcome: "succeeded", ...image }),
          );
          if (!isKept) return yield* StepCancelled.make({ reason: CANCELLED });
          yield* output.append(row.id, [Masking.ownText(`Build ${row.id} succeeded`)]);
        }, Effect.scoped),
      ),
    cleanupContext: discard,
  });

  const cleanup = StepDefinitions.define(specs.cleanup, {
    run: Effect.fn("BuildSteps.cleanup")(function* (context, { buildId }) {
      const { projectId } = yield* readDb.read(BuildRows.rowOf(buildId));
      yield* disks.removeScratch(buildId);
      yield* context.commitStepData(
        Effect.flatMap(Clock.currentTimeMillis, (now) => BuildRows.prune(projectId, now)),
      );
      yield* sweepImages;
    }),
    cleanupContext: discard,
  });

  const clearCache = StepDefinitions.define(specs.clearCache, {
    run: () => Effect.andThen(disks.clearCaches, options.checkHealth),
  });

  const steps: StepDefinitions.HandlerMap<(typeof specs)[keyof typeof specs]> = {
    [BUILD_STEPS.turn]: turn,
    [BUILD_STEPS.prepare]: prepare,
    [BUILD_STEPS.fetch]: fetch,
    [BUILD_STEPS.build]: build,
    [BUILD_STEPS.cleanup]: cleanup,
    [BUILD_STEPS.clearCache]: clearCache,
  };
  return { steps };
});

export class BuildSteps extends Context.Service<BuildSteps>()("alloco/builds/BuildSteps", {
  make,
}) {}

export const layer = (options: Options) => Layer.effect(BuildSteps, make(options));
