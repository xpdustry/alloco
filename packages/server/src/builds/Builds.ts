import { Access, Builds as Wire, Ids, OperationSteps } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as GitUrls from "#catalog/GitUrls.ts";
import { fetchIntegration } from "#catalog/Integrations.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { NOTHING_RECORDED, OperationRunner } from "#ops/OperationRunner.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BuildKit from "./BuildKit.ts";
import { BuildLogs, pageOf } from "./BuildLogs.ts";
import * as BuildRows from "./BuildRows.ts";
import * as BuildSettings from "./BuildSettings.ts";
import * as BuildSteps from "./BuildSteps.ts";

/** What to build: a Dockerfile in a Git repository, or one on its own. */
type Source =
  | Wire.BuildCreate
  | (Pick<Wire.BuildCreate, "args" | "argsFrom"> & { readonly dockerfileContent: string });

const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });
const orgOf = (project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`SELECT organisation_id FROM project WHERE id = ${project}`.pipe(
      Rows.one(OrgRow),
      Effect.map((row) => row.organisation_id),
    ),
  );

const badSource = (detail: string) => Invalid.make({ code: "invalid_build_source", detail });
const badArgs = (detail: string) => Invalid.make({ code: "invalid_build_args", detail });

/** The canonical URL of `source`'s repository, which any integration it names has to cover. */
const checkSource = Effect.fn("Builds.checkSource")(function* (
  org: Ids.OrgId,
  { repository, integrationId }: Wire.BuildCreate,
) {
  const at = GitUrls.canonical(repository);
  if ("problem" in at) return yield* badSource(`Repository: ${at.problem}`);
  if (integrationId === undefined) return at.url;
  const integration = yield* fetchIntegration(org, integrationId).pipe(
    Effect.catchTags({ NotFound: () => Effect.undefined }),
  );
  if (integration?.kind !== "git") {
    return yield* badSource(`${integrationId} is not a git integration of this organisation.`);
  }
  const { address } = integration;
  const under = GitUrls.canonical(address);
  if ("problem" in under || !GitUrls.within(at.url, under.url)) {
    return yield* badSource(
      `This integration only grants access under ${address}. Choose a matching repository or another integration.`,
    );
  }
  return at.url;
});

const buildBusy = () =>
  Conflict.make({
    code: "build_busy",
    detail: "Another build is running on this node. Try again once it finishes.",
  });

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const secrets = yield* Secrets;
  const readDb = yield* ReadDb;
  const operationRunner = yield* OperationRunner;
  const buildKit = yield* BuildKit.BuildKit;
  const logs = yield* BuildLogs;

  /** The arguments of `argsFrom`'s build, if named, with `args` over them. */
  const insertArgs = Effect.fn("Builds.insertArgs")(function* (
    org: Ids.OrgId,
    project: Ids.ProjectId,
    build: Ids.BuildId,
    { args = {}, argsFrom }: Source,
  ) {
    const sql = yield* WriteSql;
    const byName = new Map<string, Omit<BuildRows.ArgRow, "name">>();
    if (argsFrom !== undefined) {
      const [from] = yield* BuildRows.selectRows({ build: argsFrom });
      if (from?.projectId !== project)
        return yield* badArgs(`${argsFrom} is not a build of this project.`);
      for (const { name, ...arg } of yield* BuildRows.argRows(argsFrom)) byName.set(name, arg);
    }
    for (const [name, input] of Object.entries(args)) {
      if (input === null) byName.delete(name);
      else if (input.secret === true) {
        const version = yield* secrets.createVersion({
          scope: `org:${org}`,
          keyName: `build-arg:${build}:${name}`,
          plaintext: Redacted.make(input.value),
        });
        byName.set(name, { value: null, secret_version_id: version });
      } else byName.set(name, { value: input.value, secret_version_id: null });
    }
    if (byName.size > Wire.MAX_BUILD_ARGS) {
      return yield* badArgs(
        `A build takes at most ${Wire.MAX_BUILD_ARGS} arguments; this one would have ${byName.size}.`,
      );
    }
    for (const [name, { value, secret_version_id }] of byName) {
      yield* sql`
        INSERT INTO build_arg (build_id, name, value, secret_version_id)
        VALUES (${build}, ${name}, ${value}, ${secret_version_id})
      `;
    }
  });

  /** Files the build inside the commit that inserts its operation. */
  const record =
    (project: Ids.ProjectId, source: Source, build: Ids.BuildId) =>
    (actor: PrincipalLoader.Actor, operation: Ids.OperationId) =>
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const org = yield* orgOf(project);
        const from =
          "dockerfileContent" in source
            ? { content: source.dockerfileContent }
            : { ...source, content: null, repository: yield* checkSource(org, source) };
        const git = from.content === null ? from : null;
        const probe = yield* buildKit.latest;
        if (!Option.exists(probe, ({ usable }) => usable)) {
          return yield* Conflict.make({
            code: "builds_disabled",
            detail: Option.match(probe, {
              onNone: () => "This node has not checked yet whether it can run BuildKit.",
              onSome: ({ detail }) => detail,
            }),
          });
        }
        yield* sql`
          INSERT INTO build
            (id, project_id, repository, ref, context, dockerfile, dockerfile_content,
              integration_id, operation_id, actor, created_at)
          VALUES (${build}, ${project}, ${git?.repository ?? null}, ${git?.ref ?? null},
            ${git?.context ?? "."}, ${git?.dockerfile ?? "Dockerfile"}, ${from.content},
            ${git?.integrationId ?? null}, ${operation},
            ${PrincipalLoader.actorKey(actor)}, ${yield* Clock.currentTimeMillis})
        `;
        yield* insertArgs(org, project, build, source);
      });

  const list = (
    principal: PrincipalLoader.Principal,
    project: Ids.ProjectId,
    page: BuildRows.Page,
  ) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        yield* viewer.require("build.list", { project });
        const rows = yield* BuildRows.selectRows({
          project,
          page: { ...page, limit: page.limit + 1 },
        });
        const builds: ReadonlyArray<Wire.Build> = Arr.take(rows, page.limit);
        const last = builds.at(-1);
        return {
          builds,
          nextBefore: rows.length > page.limit && last !== undefined ? last.id : null,
        };
      }),
    );

  const get = (principal: PrincipalLoader.Principal, build: Ids.BuildId) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const row = yield* BuildRows.rowOf(build);
        const { deployScope: scope } = row;
        const isReader =
          scope !== null &&
          (yield* viewer.decide({ action: "config.read", targets: { scope } })).status === "allow";
        if (!isReader) yield* viewer.require("build.list", { project: row.projectId });
        const seen: Wire.Build = row;
        return seen;
      }),
    );

  const clearCache = (principal: PrincipalLoader.Principal) =>
    operationRunner
      .submit(
        principal,
        "system.builds.update",
        {},
        {
          kind: OperationSteps.BUILD.clearCache,
          scope: "node",
          steps: [{ tag: OperationSteps.BUILD.clearCache, input: {} }],
          locks: [Locks.nodeBuildsLock],
          history: { verb: "system.buildCache.cleared", detail: {} },
        },
      )
      .pipe(Effect.catchTags({ OperationBusy: buildBusy }));

  const create = Effect.fn("Builds.create")(
    function* (
      principal: PrincipalLoader.Principal,
      project: Ids.ProjectId,
      source: Wire.BuildCreate,
    ) {
      yield* BuildKit.usable(buildKit);
      const limits = yield* readDb.read(BuildSettings.read);
      const buildId = yield* Ids.make("bld");
      const operationId = yield* operationRunner.submit(
        principal,
        "build.create",
        { project },
        {
          kind: "build",
          scope: Access.projectScope(project),
          steps: BuildSteps.stepsOf(buildId, limits),
          locks: [Locks.nodeBuildsLock],
          input: { buildId },
          beforeInsert: record(project, source, buildId),
          // Lists elsewhere learn of the build as it starts, not once it ends.
          afterInsert: () =>
            Effect.map(Clock.currentTimeMillis, (now) => [
              BuildRows.changed({ id: buildId, projectId: project }, now),
            ]),
        },
      );
      return { operationId, buildId };
    },
    Effect.catchTags({ OperationBusy: buildBusy }),
  );

  /** Asks the running step to stop, and ends a build that waits for recovery. */
  const cancel = Effect.fn("Builds.cancel")(function* (
    principal: PrincipalLoader.Principal,
    build: Ids.BuildId,
  ) {
    const { projectId: project } = yield* readDb.read(BuildRows.rowOf(build));
    return yield* authorizer.run(principal, "build.cancel", { project, resource: build }, (proof) =>
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const row = yield* BuildRows.rowOf(proof.targets.resource);
        if (row.projectId !== proof.targets.project)
          return yield* NotFound.make({ resource: build });
        const result: Wire.Build = row;
        if (BuildRows.isOver(row)) return { result };
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE build SET cancel_requested_at = coalesce(cancel_requested_at, ${now})
          WHERE id = ${row.id}
        `;
        const { events, hotUpdates } =
          row.state === "needs_attention"
            ? yield* operationRunner.abandonBuildIn(proof, now).pipe(
                Effect.catchTags({
                  OperationNotRecoverable: () => Effect.succeed(NOTHING_RECORDED),
                }),
              )
            : NOTHING_RECORDED;
        return { result, events: [BuildRows.changed(row, now), ...events], hotUpdates };
      }),
    );
  });

  /** The lines after `after`, which counts within `epoch`. In another epoch the log starts over. */
  const log = Effect.fn("Builds.log")(function* (
    principal: PrincipalLoader.Principal,
    build: Ids.BuildId,
    after = 0,
    epoch?: string,
  ) {
    const { value } = yield* get(principal, build);
    const live = yield* logs.read(build);
    const current = live === undefined ? "journal" : logs.epoch;
    const reset = epoch !== undefined && epoch !== current;
    const kept = live ?? { dropped: 0, lines: yield* journaled(value.operationId) };
    const { hasMore, ...page } = pageOf(kept, reset ? 0 : after);
    const done = BuildRows.isOver(value) && !hasMore;
    return { ...page, done, epoch: current, reset } satisfies Wire.BuildLog;
  });

  /** The end of what the build's workers printed. */
  const journaled = (operation: Ids.OperationId) =>
    Effect.map(readDb.read(Journal.readOperation(operation)), (found) =>
      Arr.flatMap(Option.getOrUndefined(found)?.steps ?? [], ({ tag, checkpoint: { worker } }) =>
        (tag === OperationSteps.BUILD.fetch || tag === OperationSteps.BUILD.build) &&
        worker !== undefined &&
        "logs" in worker
          ? Arr.filter(Str.split(worker.logs, "\n"), Str.isNonEmpty)
          : [],
      ),
    );

  return { list, get, create, record, clearCache, cancel, log };
});

export class Builds extends Context.Service<Builds>()("alloco/builds/Builds", { make }) {}

export const layer = Layer.effect(Builds, make);
