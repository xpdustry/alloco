import { Access, Builds as Wire, Ids, OperationSteps } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

/** The build cannot be deployed: another project's, not succeeded, or its image is gone. */
class BuildNotDeployable extends Schema.TaggedError<BuildNotDeployable>()("BuildNotDeployable", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const Row = Schema.Struct({
  ...Wire.Build.fields,
  args: Schema.fromJsonString(Wire.Build.fields.args),
  imageAvailable: Schema.BooleanFromBit,
  createdAt: Schema.DateTimeUtcFromMillis,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
  cancelRequestedAt: Schema.NullOr(Schema.Int),
  /** The server whose deploy this build belongs to. */
  deployScope: Schema.NullOr(Access.TenantScope),
});
export type Row = typeof Row.Type;

export const isOver = ({ state }: Pick<Wire.Build, "state">) =>
  state !== "running" && state !== "needs_attention";

export interface Page {
  readonly before?: Ids.BuildId | undefined;
  readonly limit: number;
  /** Only the builds whose image a server can run. */
  readonly deployable?: boolean | undefined;
}

type Of =
  | { readonly project: Ids.ProjectId; readonly page: Page }
  | { readonly build: Ids.BuildId }
  | { readonly operation: Ids.OperationId };

// The indexes `build_project` and `build_deployable` need these exact terms.
const pageOf = (sql: Query, project: Ids.ProjectId, { before, deployable }: Page) =>
  sql.and([
    sql`b.project_id = ${project}`,
    ...(deployable === true ? [sql`b.outcome = 'succeeded' AND b.image_removed_at IS NULL`] : []),
    ...(before === undefined
      ? []
      : [
          sql`(b.created_at, b.id) < (
            SELECT created_at, id FROM build WHERE id = ${before} AND project_id = ${project}
          )`,
        ]),
  ]);

export const selectRows = (of: Of) =>
  ReadSql.use((sql) =>
    sql`
      SELECT b.id, b.project_id AS "projectId", b.repository, b.ref, b.context, b.dockerfile,
        b.dockerfile_content AS "dockerfileContent",
        b.integration_id AS "integrationId",
        (SELECT json_group_object(a.name, json_object('value', a.value, 'secret',
            json(iif(a.secret_version_id IS NULL, 'false', 'true'))))
          FROM build_arg a WHERE a.build_id = b.id) AS args,
        b.commit_sha AS "commit", b.image_id AS "imageId", b.image_bytes AS "imageBytes",
        b.outcome IS 'succeeded' AND b.image_removed_at IS NULL AS "imageAvailable",
        CASE WHEN b.outcome IS NOT NULL THEN b.outcome
          WHEN o.state IN ('needs_attention', 'cancelled') THEN o.state ELSE 'running' END AS state,
        b.error, b.operation_id AS "operationId", b.actor, b.created_at AS "createdAt",
        b.finished_at AS "finishedAt", b.cancel_requested_at AS "cancelRequestedAt",
        CASE WHEN o.kind = ${OperationSteps.DEPLOY_KIND} THEN o.scope END AS "deployScope"
      FROM build b LEFT JOIN operation o ON o.id = b.operation_id
      WHERE ${
        "project" in of
          ? pageOf(sql, of.project, of.page)
          : "build" in of
            ? sql`b.id = ${of.build}`
            : sql`b.operation_id = ${of.operation}`
      }
      ORDER BY b.created_at DESC, b.id DESC LIMIT ${"project" in of ? of.page.limit : 1}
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

export const changed = (build: Pick<Wire.Build, "id" | "projectId">, now: number) =>
  resourceChanged({
    scope: Access.projectScope(build.projectId),
    resourceId: build.id,
    revision: null,
    kind: "build",
    now,
  });

type End =
  | { readonly outcome: "succeeded"; readonly imageId: string; readonly imageBytes: number }
  | { readonly outcome: "failed" | "cancelled"; readonly error: string };

/** Ends the build, unless it already ended or a cancel was asked before it succeeded. */
export const finish = Effect.fn("BuildRows.finish")(function* (
  build: Pick<Wire.Build, "id" | "projectId">,
  end: End,
  now: number,
) {
  const sql = yield* WriteSql;
  const image = end.outcome === "succeeded" ? end : { imageId: null, imageBytes: null };
  const ended = yield* sql`
    UPDATE build SET outcome = ${end.outcome}, error = ${"error" in end ? end.error : null},
      image_id = ${image.imageId}, manifest_digest = ${image.imageId},
      image_bytes = ${image.imageBytes}, finished_at = ${now}
    WHERE id = ${build.id} AND outcome IS NULL
      AND (cancel_requested_at IS NULL OR ${end.outcome} <> 'succeeded')
    RETURNING id
  `;
  return ended.length === 0 ? [] : [changed(build, now)];
});

const BUILD_TAG = /^alloco\.local\/build:(bld_[0-9a-z]+)$/u;

export const builtFrom = (image: string): Option.Option<Ids.BuildId> =>
  Option.filter(Option.fromNullishOr(BUILD_TAG.exec(image)?.[1]), Schema.is(Ids.BuildId));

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
  const refused = (why: string) => BuildNotDeployable.make({ detail: `${build} ${why}` });
  const [row] = yield* selectRows({ build });
  if (row?.projectId !== project) return yield* refused("is not a build of this project.");
  const { imageId } = row;
  if (row.state !== "succeeded" || imageId === null) return yield* refused("has not succeeded.");
  if (!row.imageAvailable) return yield* refused("lost its image on this node. Build it again.");
  return { ...row, imageId };
});

const ImageRow = Schema.Struct({
  id: Ids.BuildId,
  projectId: Ids.ProjectId,
  imageId: Schema.String,
});

/** The succeeded builds that say their image is on this node. */
export const offered = ReadSql.use((sql) =>
  sql`
    SELECT id, project_id AS "projectId", image_id AS "imageId" FROM build
    WHERE outcome = 'succeeded' AND image_removed_at IS NULL AND image_id IS NOT NULL
  `.pipe(Rows.all(ImageRow)),
);

export const markRemoved = Effect.fn("BuildRows.markRemoved")(function* (
  builds: ReadonlyArray<typeof ImageRow.Type>,
  now: number,
) {
  const sql = yield* WriteSql;
  const ids = Arr.map(builds, ({ id }) => id);
  yield* sql`UPDATE build SET image_removed_at = ${now} WHERE ${sql.in("id", ids)}`;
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
    SELECT 1 FROM operation d WHERE d.id = b.operation_id AND d.finished_at IS NULL
      AND d.kind = ${OperationSteps.DEPLOY_KIND}
  )
)`;

/** Builds whose image may leave the engine: they did not succeed, or are pruned and unused. */
export const unwanted = ReadSql.use((sql) =>
  sql`
    SELECT b.id FROM build b WHERE b.outcome <> 'succeeded'
      OR (b.image_removed_at IS NOT NULL AND NOT ${pinnedByUnit(sql)})
  `.pipe(Rows.ids),
);

/** How many images a project keeps besides those its servers use. */
export const KEEP_PER_PROJECT = 5;

const PrunedRow = Schema.Struct({ id: Ids.BuildId, projectId: Ids.ProjectId });

/** Marks images before the engine drops them, so no deploy pins one that is going. */
export const prune = Effect.fn("BuildRows.prune")(function* (project: Ids.ProjectId, now: number) {
  const sql = yield* WriteSql;
  const old = yield* sql`
    UPDATE build AS b SET image_removed_at = ${now}
    WHERE NOT ${pinnedByUnit(sql)} AND b.id IN (
      SELECT id FROM build
      WHERE project_id = ${project} AND outcome = 'succeeded' AND image_removed_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ${KEEP_PER_PROJECT}
    )
    RETURNING id, project_id AS "projectId"
  `.pipe(Rows.all(PrunedRow));
  return { result: undefined, events: Arr.map(old, (build) => changed(build, now)) };
});
