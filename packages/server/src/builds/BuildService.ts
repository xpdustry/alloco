import { Access, type Builds as Wire, Ids, OperationSteps } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { Forbidden } from "#access/AccessErrors.ts";
import { Authorizer, type ReadFailure, type RunFailure, type Seen } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as GitUrls from "#catalog/GitUrls.ts";
import { fetchIntegration } from "#catalog/IntegrationService.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import type { OperationBusy } from "#ops/OperationErrors.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { NOTHING_RECORDED, type RecordedOperation } from "#ops/OperationSubmission.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { type StoreFailure, NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import * as BuildArgs from "./BuildArgs.ts";
import { BuildKit } from "./BuildKit.ts";
import { BuildLogs, JOURNAL_EPOCH, type Page, pageOf } from "./BuildLogs.ts";
import * as BuildObjects from "./BuildObjects.ts";
import * as BuildRows from "./BuildRows.ts";
import * as BuildSettings from "./BuildSettings.ts";
import * as BuildSteps from "./BuildSteps.ts";

type Refused = Forbidden | NotFound;

interface ListPage {
  readonly builds: ReadonlyArray<Wire.Build>;
  readonly nextBefore: Ids.BuildId | null;
}

interface Shape {
  /** Lists a page of builds for `project`, newest first. */
  readonly list: (
    principal: PrincipalLoader.Principal,
    project: Ids.ProjectId,
    page: BuildRows.Page,
  ) => Effect.Effect<Seen<ListPage>, ReadFailure<Refused>>;
  readonly get: (
    principal: PrincipalLoader.Principal,
    build: Ids.BuildId,
  ) => Effect.Effect<Seen<Wire.Build>, ReadFailure<Refused | NotFound>>;
  /** Submits a build operation that builds `source` for `project`. */
  readonly create: (
    principal: PrincipalLoader.Principal,
    project: Ids.ProjectId,
    source: Wire.BuildCreate,
  ) => Effect.Effect<
    Wire.BuildAccepted,
    RunFailure<OperationBusy | Conflict | Invalid> | StoreFailure
  >;
  readonly record: (
    project: Ids.ProjectId,
    source: Wire.BuildCreate,
    build: Ids.BuildId,
  ) => (
    actor: PrincipalLoader.Actor,
    operation: Ids.OperationId,
  ) => Effect.Effect<void, Invalid | Conflict | SqlError.SqlError, Tx>;
  readonly clearCache: (
    principal: PrincipalLoader.Principal,
  ) => Effect.Effect<Ids.OperationId, RunFailure<OperationBusy> | StoreFailure>;
  /** Requests cancellation of an active build (killing its worker or abandoning a `needs_attention` op); no-op if already finished. */
  readonly cancel: (
    principal: PrincipalLoader.Principal,
    build: Ids.BuildId,
  ) => Effect.Effect<Wire.Build, RunFailure<NotFound> | NotFound | StoreFailure>;
  /** Reads build log lines after `after` within `epoch`; resets to line 1 with `reset: true` on epoch mismatch. */
  readonly log: (
    principal: PrincipalLoader.Principal,
    build: Ids.BuildId,
    after: number | undefined,
    epoch?: string,
  ) => Effect.Effect<Wire.BuildLog, ReadFailure<Refused | NotFound>>;
}

export class Builds extends Context.Service<Builds, Shape>()("alloco/builds/Builds") {}

const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });

/** Canonicalizes `source.repository` and verifies any attached `git` integration covers it. */
const checkSource = Effect.fn("Builds.checkSource")(function* (
  project: Ids.ProjectId,
  source: Wire.BuildCreate,
) {
  const repository = GitUrls.canonical(source.repository);
  if ("problem" in repository) {
    return yield* Invalid.make({
      code: "invalid_build_source",
      detail: `Repository: ${repository.problem}`,
    });
  }
  if (source.integrationId === undefined) return repository.url;
  const sql = yield* ReadSql;
  const owner = yield* sql`SELECT organisation_id FROM project WHERE id = ${project}`.pipe(
    Rows.oneOption(OrgRow),
  );
  const integration = Option.isNone(owner)
    ? undefined
    : yield* fetchIntegration(owner.value.organisation_id, source.integrationId).pipe(
        Effect.catchTags({ NotFound: () => Effect.undefined }),
      );
  if (integration?.kind !== "git") {
    return yield* Invalid.make({
      code: "invalid_build_source",
      detail: `${source.integrationId} is not a git integration of this organisation.`,
    });
  }
  const under = GitUrls.canonical(integration.address);
  if ("problem" in under || !GitUrls.within(repository.url, under.url)) {
    return yield* Invalid.make({
      code: "invalid_build_source",
      detail: `This integration only grants access under ${integration.address}. Choose a matching repository or another integration.`,
    });
  }
  return repository.url;
});

/** The arguments `source` builds with: `argsFrom`'s, if named, with `args` applied over them. */
const argsOf = Effect.fn("Builds.argsOf")(function* (
  project: Ids.ProjectId,
  source: Wire.BuildCreate,
) {
  if (source.argsFrom === undefined)
    return yield* BuildArgs.checked(BuildArgs.merge([], source.args));
  const from = yield* BuildRows.rowOf(source.argsFrom).pipe(
    Effect.catchTags({ NotFound: () => Effect.undefined }),
  );
  if (from?.project_id !== project) {
    return yield* Invalid.make({
      code: "invalid_build_args",
      detail: `${source.argsFrom} is not a build of this project.`,
    });
  }
  const inherited = yield* BuildRows.argRows(from.id);
  return yield* BuildArgs.checked(BuildArgs.merge(inherited, source.args));
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const secrets = yield* Secrets;
  const readDb = yield* ReadDb;
  const operationRunner = yield* OperationRunner;
  const engine = yield* Engine;
  const buildKit = yield* BuildKit;
  const logs = yield* BuildLogs;

  const list: Shape["list"] = (principal, project, page) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("build.list", { project }),
        Effect.map(
          BuildRows.selectRows({ project, page: { ...page, limit: page.limit + 1 } }),
          (rows) => {
            const builds = Arr.map(Arr.take(rows, page.limit), BuildRows.buildOf);
            const last = Arr.last(builds);
            return {
              builds,
              nextBefore: rows.length > page.limit && Option.isSome(last) ? last.value.id : null,
            };
          },
        ),
      ),
    );

  const get: Shape["get"] = (principal, build) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const row = yield* BuildRows.rowOf(build);
        const scope = row.deploy_scope;
        const reads =
          scope === null
            ? null
            : yield* viewer.decide({ action: "config.read", targets: { scope } });
        if (reads?.status !== "allow") {
          yield* viewer.require("build.list", { project: row.project_id });
        }
        return BuildRows.buildOf(row);
      }),
    );

  const recordBuild =
    (project: Ids.ProjectId, source: Wire.BuildCreate, build: Ids.BuildId) =>
    (actor: PrincipalLoader.Actor, operation: Ids.OperationId) =>
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const repository = yield* checkSource(project, source);
        const probe = yield* buildKit.latest;
        if (Option.isNone(probe) || !probe.value.usable) {
          return yield* Conflict.make({
            code: "builds_disabled",
            detail: Option.match(probe, {
              onNone: () => "This node has not checked yet whether it can run BuildKit.",
              onSome: (found) => found.detail,
            }),
          });
        }
        const args = yield* argsOf(project, source);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO build
            (id, project_id, repository, ref, context, dockerfile, integration_id, operation_id,
              actor, created_at)
          VALUES (${build}, ${project}, ${repository}, ${source.ref}, ${source.context ?? "."},
            ${source.dockerfile ?? "Dockerfile"}, ${source.integrationId ?? null}, ${operation},
            ${PrincipalLoader.actorKey(actor)}, ${now})
        `;
        const owner = yield* sql`SELECT organisation_id FROM project WHERE id = ${project}`.pipe(
          Rows.one(OrgRow),
        );
        yield* BuildArgs.insert(secrets, owner.organisation_id, build, args);
      });

  const clearCache: Shape["clearCache"] = (principal) =>
    operationRunner.submit(
      principal,
      "system.builds.update",
      {},
      {
        kind: OperationSteps.BUILD.clearCache,
        scope: "node",
        steps: [{ tag: OperationSteps.BUILD.clearCache, input: {} }],
        history: { verb: "system.buildCache.cleared", detail: {} },
      },
    );

  const afterClearing = Effect.fn("Builds.afterClearing")(function* (busy: OperationBusy) {
    for (const id of busy.operations ?? []) {
      const holder = yield* readDb.read(Journal.readOperation(id));
      if (!Option.exists(holder, ({ kind }) => kind === OperationSteps.BUILD.clearCache))
        return yield* busy;
      yield* operationRunner
        .awaitOperation(id)
        .pipe(Effect.catchTags({ NotFound: () => Effect.void }));
    }
  });

  const create: Shape["create"] = Effect.fn("Builds.create")(
    function* (principal, project, source) {
      yield* Effect.ignore(buildKit.usable);
      const limits = yield* readDb.read(BuildSettings.read);
      const build = yield* Ids.make("bld");
      const submitted = operationRunner
        .submit(
          principal,
          "build.create",
          { project },
          {
            kind: "build",
            scope: Access.projectScope(project),
            steps: BuildSteps.stepsOf(build, limits),
            locks: [Locks.nodeBuildsLock],
            input: { buildId: build },
            beforeInsert: recordBuild(project, source, build),
            // Lists elsewhere learn of the build as it starts, not once it ends.
            afterInsert: () =>
              Effect.map(Clock.currentTimeMillis, (now) => [
                BuildRows.changed({ id: build, project_id: project }, now),
              ]),
          },
        )
        .pipe(Effect.map((operationId): Wire.BuildAccepted => ({ operationId, buildId: build })));
      return yield* submitted.pipe(
        Effect.catchTags({
          OperationBusy: (busy) => Effect.andThen(afterClearing(busy), submitted),
        }),
      );
    },
    Effect.catchTags({
      OperationBusy: () =>
        Conflict.make({
          code: "build_busy",
          detail: "Another build is running on this node. Try again once it finishes.",
        }),
    }),
  );

  const stopWorkers = (operation: Ids.OperationId) =>
    BuildObjects.stopWorkers(engine, operation).pipe(
      Effect.catch((error) => Effect.logWarning("a cancelled build's worker kept running", error)),
    );

  const cancel: Shape["cancel"] = Effect.fn("Builds.cancel")(function* (principal, build) {
    const { project, operation } = yield* readDb.read(
      Effect.map(BuildRows.rowOf(build), (row) => ({
        project: row.project_id,
        operation: row.operation_id,
      })),
    );
    const abandoned = yield* Ref.make(false);
    const ran = yield* authorizer.run(
      principal,
      "build.cancel",
      { project, resource: build },
      Effect.fn("Builds.cancelBody")(function* (proof) {
        const sql = yield* WriteSql;
        yield* Ref.set(abandoned, false);
        const row = yield* BuildRows.rowOf(proof.targets.resource);
        if (row.project_id !== proof.targets.project) {
          return yield* NotFound.make({ resource: build });
        }
        const unchanged = { result: BuildRows.buildOf(row) };
        if (row.outcome !== null) return unchanged;
        const now = yield* Clock.currentTimeMillis;
        const asked =
          row.cancel_requested_at === null
            ? yield* Effect.as(
                sql`UPDATE build SET cancel_requested_at = ${now} WHERE id = ${row.id}`,
                [BuildRows.changed(row, now)],
              )
            : [];
        const stopping: RecordedOperation =
          row.operation_state === "needs_attention"
            ? yield* operationRunner.abandonBuildIn(proof, now).pipe(
                Effect.tap(() => Ref.set(abandoned, true)),
                Effect.catchTags({
                  OperationNotRecoverable: () => Effect.succeed(NOTHING_RECORDED),
                }),
              )
            : NOTHING_RECORDED;
        return {
          ...unchanged,
          events: [...asked, ...stopping.events],
          hotUpdates: stopping.hotUpdates,
        };
      }),
    );
    if (yield* Ref.get(abandoned)) {
      yield* operationRunner
        .awaitOperation(operation)
        .pipe(Effect.catchTags({ NotFound: (error) => Effect.die(error) }));
    } else {
      const row = yield* readDb.read(BuildRows.rowOf(build));
      if (row.outcome === null && row.operation_state === "running") {
        yield* stopWorkers(row.operation_id);
      }
    }
    return ran;
  });

  const log: Shape["log"] = Effect.fn("Builds.log")(function* (principal, build, after, epoch) {
    const { value } = yield* get(principal, build);
    const done = BuildRows.isOver(value);
    const fromIn = (current: string) =>
      epoch !== undefined && epoch !== current ? 0 : (after ?? 0);
    const answer = (current: string, page: Page): Wire.BuildLog => ({
      entries: page.entries,
      next: page.next,
      done: done && !page.hasMore,
      epoch: current,
      reset: epoch !== undefined && epoch !== current,
    });
    const kept = yield* logs.read(build, fromIn(logs.epoch));
    if (Option.isSome(kept)) return answer(logs.epoch, kept.value);
    const operation = yield* readDb.read(Journal.readOperation(value.operationId));
    const lines = Option.match(operation, { onNone: () => [], onSome: BuildSteps.harvestedLogs });
    const numbered = Arr.map(lines, (text, index) => ({ seq: index + 1, text }));
    return answer(JOURNAL_EPOCH, pageOf(numbered, fromIn(JOURNAL_EPOCH)));
  });

  return Builds.of({
    list,
    get,
    create,
    record: recordBuild,
    clearCache,
    cancel,
    log,
  });
});

export const layer = Layer.effect(Builds, make);
