import { Access, type Builds as Wire, Ids, OperationSteps } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BuildLifecycle from "./BuildLifecycle.ts";

/** Referenced build cannot be deployed (wrong project, not succeeded, or image pruned). */
class BuildNotDeployable extends Schema.TaggedError<BuildNotDeployable>()("BuildNotDeployable", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const Row = Schema.Struct({
  id: Ids.BuildId,
  project_id: Ids.ProjectId,
  repository: Schema.String,
  ref: Schema.String,
  context: Schema.String,
  dockerfile: Schema.String,
  integration_id: Schema.NullOr(Ids.IntegrationId),
  /** Each argument's plain value by name, `null` for a sealed one. */
  args: Schema.fromJsonString(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
  operation_id: Ids.OperationId,
  actor: Access.Actor,
  commit_sha: Schema.NullOr(Schema.String),
  image_id: Schema.NullOr(Schema.String),
  image_bytes: Schema.NullOr(Schema.Int),
  outcome: Schema.NullOr(Schema.Literals(["succeeded", "failed", "cancelled"])),
  error: Schema.NullOr(Schema.String),
  cancel_requested_at: Schema.NullOr(Schema.Int),
  image_removed_at: Schema.NullOr(Schema.Int),
  created_at: Schema.DateTimeUtcFromMillis,
  finished_at: Schema.NullOr(Schema.DateTimeUtcFromMillis),
  operation_state: Schema.NullOr(Schema.String),
  /** The server whose deploy this build belongs to. */
  deploy_scope: Schema.NullOr(Access.TenantScope),
});
export type Row = typeof Row.Type;

const stateOf = (row: Row): Wire.BuildState => {
  if (row.outcome !== null) return row.outcome;
  if (row.operation_state === "needs_attention" || row.operation_state === "cancelled") {
    return row.operation_state;
  }
  return "running";
};

export const buildOf = (row: Row): Wire.Build => ({
  id: row.id,
  projectId: row.project_id,
  repository: row.repository,
  ref: row.ref,
  context: row.context,
  dockerfile: row.dockerfile,
  integrationId: row.integration_id,
  args: Record.map(row.args, (value): Wire.BuildArg => ({ value, secret: value === null })),
  commit: row.commit_sha,
  imageId: row.image_id,
  imageBytes: row.image_bytes,
  imageAvailable: row.outcome === "succeeded" && row.image_removed_at === null,
  state: stateOf(row),
  error: row.error,
  operationId: row.operation_id,
  actor: row.actor,
  createdAt: row.created_at,
  finishedAt: row.finished_at,
});

export const isOver = (build: Wire.Build) =>
  build.state !== "running" && build.state !== "needs_attention";

/**
 * At most `limit` builds older than `before`, which must be one of the project's own; with
 * `deployable`, only those whose image a server can run.
 */
export interface Page {
  readonly before?: Ids.BuildId | undefined;
  readonly limit: number;
  readonly deployable?: boolean | undefined;
}

type Of =
  | { readonly project: Ids.ProjectId; readonly page?: Page }
  | { readonly build: Ids.BuildId }
  | { readonly operation: Ids.OperationId };

// Ordered by time, the ID only breaking ties: through `build_project (project_id, created_at, id)`,
// or `build_deployable` with the same columns, whose condition these terms repeat word for word.
const pageOf = (sql: Query, project: Ids.ProjectId, page: Page | undefined) =>
  sql.and([
    sql`b.project_id = ${project}`,
    ...(page?.deployable === true
      ? [sql`b.outcome = 'succeeded' AND b.image_removed_at IS NULL`]
      : []),
    ...(page?.before === undefined
      ? []
      : [
          sql`(b.created_at, b.id) < (
            SELECT created_at, id FROM build WHERE id = ${page.before} AND project_id = ${project}
          )`,
        ]),
  ]);

const whereOf = (sql: Query, of: Of) =>
  "project" in of
    ? pageOf(sql, of.project, of.page)
    : "build" in of
      ? sql`b.id = ${of.build}`
      : sql`b.operation_id = ${of.operation}`;

export const selectRows = (of: Of) =>
  ReadSql.use((sql) =>
    sql`
      SELECT b.id, b.project_id, b.repository, b.ref, b.context, b.dockerfile, b.integration_id,
        (SELECT json_group_object(a.name, CASE WHEN a.secret_version_id IS NULL THEN a.value END)
          FROM build_arg a WHERE a.build_id = b.id) AS args,
        b.operation_id, b.actor, b.commit_sha, b.image_id, b.image_bytes, b.outcome, b.error,
        b.cancel_requested_at, b.image_removed_at, b.created_at, b.finished_at,
        o.state AS operation_state,
        CASE WHEN o.kind = ${OperationSteps.DEPLOY_KIND} THEN o.scope END AS deploy_scope
      FROM build b LEFT JOIN operation o ON o.id = b.operation_id
      WHERE ${whereOf(sql, of)}
      ORDER BY b.created_at DESC, b.id DESC
      ${"page" in of && of.page !== undefined ? sql`LIMIT ${of.page.limit}` : sql``}
    `.pipe(Rows.all(Row)),
  );

export const rowOf = (build: Ids.BuildId) =>
  Effect.flatMap(
    selectRows({ build }),
    Rows.firstOr(() => NotFound.make({ resource: build })),
  );

const ArgRow = Schema.Struct({
  name: Schema.String,
  value: Schema.NullOr(Schema.String),
  secret_version_id: Schema.NullOr(Ids.SecretVersionId),
});
export type ArgRow = typeof ArgRow.Type;

/** `build`'s arguments as stored: a plain value, or the sealed version of a secret one. */
export const argRows = (build: Ids.BuildId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT name, value, secret_version_id FROM build_arg WHERE build_id = ${build} ORDER BY name
    `.pipe(Rows.all(ArgRow)),
  );

export const changed = (row: Pick<Row, "id" | "project_id">, now: number) =>
  resourceChanged({
    scope: Access.projectScope(row.project_id),
    resourceId: row.id,
    revision: null,
    kind: "build",
    now,
  });

/** Records a build outcome once (`WHERE outcome IS NULL`) and returns the `build.changed` event if updated. */
export const finish = Effect.fn("BuildRows.finish")(function* (
  row: Row,
  proposed: BuildLifecycle.Outcome,
  now: number,
) {
  const ended = BuildLifecycle.settle(row, proposed);
  if (ended === null) return [];
  const sql = yield* WriteSql;
  const rows =
    ended.outcome === "succeeded"
      ? yield* sql`
          UPDATE build SET outcome = 'succeeded', image_id = ${ended.imageId},
            manifest_digest = ${ended.imageId}, image_bytes = ${ended.imageBytes}, error = NULL, finished_at = ${now}
          WHERE id = ${row.id} AND outcome IS NULL
          RETURNING id
        `
      : yield* sql`
          UPDATE build SET outcome = ${ended.outcome}, error = ${ended.error}, finished_at = ${now}
          WHERE id = ${row.id} AND outcome IS NULL
          RETURNING id
        `;
  return rows.length === 0 ? [] : [changed(row, now)];
});

const BUILD_TAG = /^alloco\.local\/build:(bld_[0-9a-z]+)$/u;
const isBuildId = Schema.is(Ids.BuildId);

export const builtFrom = (image: string): Option.Option<Ids.BuildId> => {
  const found = BUILD_TAG.exec(image)?.[1];
  return found !== undefined && isBuildId(found) ? Option.some(found) : Option.none();
};

/** A unit pins a registry image as `repo@sha256:...`, but a build's image as its bare digest. */
export const isBuiltDigest = Str.startsWith("sha256:");

/** What to do about a built image, given by its tag or digest, that no registry can supply. */
export const goneDetail = (image: string) =>
  `The built image ${Option.getOrElse(builtFrom(image), () => image)} is not on this node. Build it again, then deploy the new build.`;

/** Verifies `build` belongs to `project`, succeeded, and still has its image on this node. */
export const deployable = Effect.fn("BuildRows.deployable")(function* (
  project: Ids.ProjectId,
  build: Ids.BuildId,
) {
  const [row] = yield* selectRows({ build });
  if (row === undefined || row.project_id !== project) {
    return yield* BuildNotDeployable.make({ detail: `${build} is not a build of this project.` });
  }
  if (row.outcome !== "succeeded" || row.image_id === null) {
    return yield* BuildNotDeployable.make({ detail: `${build} has not succeeded.` });
  }
  if (row.image_removed_at !== null) {
    return yield* BuildNotDeployable.make({
      detail: `The image for ${build} was removed from this node. Build it again.`,
    });
  }
  return { ...row, image_id: row.image_id };
});

const PrunedRow = Schema.Struct({ id: Ids.BuildId, image_id: Schema.String });

/** Returns all builds marked `image_removed_at IS NOT NULL` so a crash before the engine untags one is retried. */
export const pruned = (project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`SELECT id, image_id FROM build WHERE project_id = ${project} AND image_removed_at IS NOT NULL`.pipe(
      Rows.all(PrunedRow),
      Effect.map(Arr.map((row) => row.id)),
    ),
  );

const ImageRow = Schema.Struct({
  id: Ids.BuildId,
  project_id: Ids.ProjectId,
  image_id: Schema.String,
});
export type ImageRow = typeof ImageRow.Type;

/** Builds offered for deployment, with the image each needs. */
export const offered = ReadSql.use((sql) =>
  sql`
    SELECT id, project_id, image_id FROM build
    WHERE outcome = 'succeeded' AND image_removed_at IS NULL AND image_id IS NOT NULL
  `.pipe(Rows.all(ImageRow)),
);

export const markRemoved = Effect.fn("BuildRows.markRemoved")(function* (
  builds: ReadonlyArray<ImageRow>,
  now: number,
) {
  const sql = yield* WriteSql;
  yield* sql`
    UPDATE build SET image_removed_at = ${now}
    WHERE image_removed_at IS NULL AND ${sql.in(
      "id",
      Arr.map(builds, ({ id }) => id),
    )}
  `;
  return { result: undefined, events: Arr.map(builds, (build) => changed(build, now)) };
});

/** Run by a live server, kept for its undo, or on its way to one. */
const pinnedByUnit = (sql: Query) => sql`(
  EXISTS (
    SELECT 1 FROM unit u JOIN effective_spec s
      ON s.id = u.desired_spec_id OR s.id = u.applied_spec_id
    WHERE u.deleted_at IS NULL AND s.image_digest = b.image_id
  ) OR EXISTS (
    SELECT 1 FROM unit u JOIN unit_source s ON s.unit_id = u.id
    WHERE u.deleted_at IS NULL AND s.image_digest = b.image_id
  ) OR EXISTS (
    SELECT 1 FROM operation d
    WHERE d.id = b.operation_id AND d.finished_at IS NULL AND d.kind = 'unit.deploy'
  )
)`;

const IdRow = Schema.Struct({ id: Ids.BuildId });

/** Eligible for image removal: non-succeeded or pruned builds not pinned by any live unit's spec. */
const letGo = (sql: Query) => sql`(
  (b.image_removed_at IS NOT NULL OR b.outcome IS NOT 'succeeded') AND NOT ${pinnedByUnit(sql)}
)`;

export const unwanted = ReadSql.use((sql) =>
  sql`
    SELECT b.id FROM build b LEFT JOIN operation o ON o.id = b.operation_id
    WHERE (o.state IS NULL OR o.state NOT IN ('running', 'needs_attention')) AND ${letGo(sql)}
  `.pipe(Rows.all(IdRow), Effect.map(Arr.map((row) => row.id))),
);

export const discardable = (build: Ids.BuildId) =>
  ReadSql.use((sql) =>
    sql`SELECT b.id FROM build b WHERE b.id = ${build} AND ${letGo(sql)}`.pipe(
      Rows.all(IdRow),
      Effect.map((rows) => rows.length > 0),
    ),
  );

/** Number of recent succeeded build images retained per project (in addition to unit-pinned images). */
export const KEEP_PER_PROJECT = 5;

/**
 * Marks succeeded builds beyond `KEEP_PER_PROJECT` (excluding unit-pinned images) as pruned in
 * SQLite before untagging in the engine so concurrent deploys cannot pin an image being removed.
 */
export const markPruned = Effect.fn("BuildRows.markPruned")(function* (
  project: Ids.ProjectId,
  now: number,
) {
  const sql = yield* WriteSql;
  const kept = yield* sql`
    SELECT b.id, b.image_id FROM build b
    WHERE b.project_id = ${project} AND b.outcome = 'succeeded' AND b.image_removed_at IS NULL
      AND b.image_id IS NOT NULL
    ORDER BY b.created_at DESC, b.id DESC
  `.pipe(Rows.all(PrunedRow));
  const pinned = yield* sql`
    SELECT b.id, b.image_id FROM build b
    WHERE b.project_id = ${project} AND b.image_id IS NOT NULL AND ${pinnedByUnit(sql)}
  `.pipe(Rows.all(PrunedRow));
  const keep = new Set(Arr.map(pinned, (row) => row.id));
  const pruned = Arr.filter(Arr.drop(kept, KEEP_PER_PROJECT), (row) => !keep.has(row.id));
  for (const row of pruned) {
    yield* sql`UPDATE build SET image_removed_at = ${now} WHERE id = ${row.id}`;
  }
  return Arr.map(pruned, (row) => row.id);
});
