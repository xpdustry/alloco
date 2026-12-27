import { Access, Ids, OperationSteps, Sources } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as BuildRows from "#builds/BuildRows.ts";
import { CONTAINED } from "#catalog/UnitRows.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

const ReleaseRow = Schema.Struct({
  ...Sources.UnitRelease.fields,
  deployedAt: Schema.DateTimeUtcFromMillis,
});

const Row = Schema.Struct({
  ...ReleaseRow.fields,
  place: Schema.Literals(["current", "previous"]),
  deployId: Schema.NullOr(Ids.OperationId),
  follows: Schema.NullOr(Schema.String),
  repository: Schema.NullOr(Schema.String),
  context: Schema.NullOr(Schema.String),
  dockerfile: Schema.NullOr(Schema.String),
  integrationId: Schema.NullOr(Ids.IntegrationId),
});
type Row = typeof Row.Type;

export const read = Effect.fn("UnitSources.read")(function* (unit: Ids.UnitId) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT s.place, s.image_ref AS image, s.image_digest AS "imageDigest", s.build_id AS "buildId",
      s.deploy_id AS "deployId", s.deployed_at AS "deployedAt", s.ref AS follows, b.repository,
      b.context, b.dockerfile, b.integration_id AS "integrationId", b.ref, b.commit_sha AS "commit"
    FROM unit_source s LEFT JOIN build b ON b.id = s.build_id
    WHERE s.unit_id = ${unit}
  `.pipe(Rows.all(Row));
  const at = (place: Row["place"]) => rows.find((row) => row.place === place) ?? null;
  return { current: at("current"), previous: at("previous") };
});

const releaseOf = (row: Row): Sources.UnitRelease =>
  Struct.pick(row, ["image", "imageDigest", "buildId", "ref", "commit", "deployedAt"]);

/** Tells a server's source from the one it had before, also when it goes back to an earlier image. */
export const standingOf = (release: Sources.UnitRelease | null) =>
  release === null
    ? ""
    : `${release.image} ${release.imageDigest} ${DateTime.toEpochMillis(release.deployedAt)}`;

/**
 * Whether `build` was made from the source the server has now. The parts in `given` came with the
 * deploy itself, so they may differ.
 */
export const isFollowedBy = Effect.fn("UnitSources.isFollowedBy")(function* (
  held: Row,
  build: BuildRows.Row,
  given: ReadonlyArray<string>,
) {
  if (held.buildId === null) return false;
  const partsOf = Effect.fnUntraced(function* (
    id: Ids.BuildId,
    source: Readonly<Record<string, string | null>>,
  ) {
    const args = yield* BuildRows.argRows(id);
    const parts = [
      ...Object.entries(source),
      ...args.map((arg) => [`args.${arg.name}`, arg.secret_version_id ?? `=${arg.value}`] as const),
    ];
    return Object.fromEntries(parts.filter(([part]) => !given.includes(part)));
  });
  const { repository, context, dockerfile } = build;
  const now = yield* partsOf(held.buildId, {
    ...Struct.pick(held, ["repository", "context", "dockerfile", "integrationId"]),
    ref: held.follows,
  });
  const made = yield* partsOf(build.id, {
    repository,
    context,
    dockerfile,
    integrationId: build.integration_id,
    ref: build.ref,
  });
  return Equal.equals(now, made);
});

const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/**
 * The ref a server follows once it runs `build`. A CI job builds a commit of the branch the server
 * already follows, so such a build leaves the branch as it is.
 */
const followedRef = (build: BuildRows.Row, held: Row | null) =>
  FULL_COMMIT.test(build.ref) &&
  held?.repository === build.repository &&
  held.context === build.context &&
  held.dockerfile === build.dockerfile
    ? (held.follows ?? build.ref)
    : build.ref;

/** Files the server's image under the deploy that found it there already. */
export const confirm = Effect.fn("UnitSources.confirm")(function* (
  unitId: Ids.UnitId,
  deploy: Ids.OperationId,
) {
  const sql = yield* WriteSql;
  yield* sql`
    UPDATE unit_source SET deploy_id = ${deploy} WHERE unit_id = ${unitId} AND place = 'current'
  `;
});

/** A run without a readiness check is ready as it starts, so one that crashes sooner was not. */
const LASTING_MS = 10_000;

/** Whether a run was ready since the server is on `held`. A start always takes the saved image. */
const wasReady = (unitId: Ids.UnitId, held: Row) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql`
        SELECT 1 FROM run WHERE unit_id = ${unitId} AND ready_at IS NOT NULL
          AND started_at >= ${DateTime.toEpochMillis(held.deployedAt)}
          AND NOT (
            ready_probe_json IS NULL AND coalesce(cause, '') IN ('crash', 'after OOM')
            AND exited_at - started_at < ${LASTING_MS}
          ) LIMIT 1
      `.values,
      (rows) => rows.length > 0,
    ),
  );

/**
 * Records the image a server moves to. An undo goes back to the one it leaves, or to the one
 * before if the one it leaves was never ready.
 */
export const record = Effect.fn("UnitSources.record")(function* (moved: {
  readonly unitId: Ids.UnitId;
  readonly recipeRevisionId: Ids.RecipeRevisionId | null;
  readonly image: string;
  readonly imageDigest: string;
  /** The server follows exactly the ref of this build, even when it is a commit. */
  readonly followsBuild: boolean;
  readonly deploy: Ids.OperationId | null;
  readonly now: number;
}) {
  const sql = yield* WriteSql;
  const { unitId, image, imageDigest, now } = moved;
  const { current: held, previous } = yield* read(unitId);
  if (held?.image === image && held.imageDigest === imageDigest) return;
  if (moved.recipeRevisionId !== null) {
    yield* sql`DELETE FROM unit_source WHERE unit_id = ${unitId}`;
  } else if (held !== null && held.imageDigest !== imageDigest) {
    if (previous === null || (yield* wasReady(unitId, held))) {
      yield* sql`DELETE FROM unit_source WHERE unit_id = ${unitId} AND place = 'previous'`;
      yield* sql`UPDATE unit_source SET place = 'previous' WHERE unit_id = ${unitId}`;
    } else {
      yield* sql`
        DELETE FROM unit_source WHERE unit_id = ${unitId}
          AND (place = 'current' OR image_digest = ${imageDigest})
      `;
    }
  } else {
    yield* sql`DELETE FROM unit_source WHERE unit_id = ${unitId} AND place = 'current'`;
  }
  // Another name for the same image: the runs it had still count.
  const since = held?.imageDigest === imageDigest ? DateTime.toEpochMillis(held.deployedAt) : now;
  const id = BuildRows.builtFrom(image);
  const [build] = Option.isNone(id) ? [] : yield* BuildRows.selectRows({ build: id.value });
  const ref =
    build === undefined ? null : moved.followsBuild ? build.ref : followedRef(build, held);
  yield* sql`
    INSERT INTO unit_source
      (unit_id, place, image_ref, image_digest, build_id, ref, deploy_id, deployed_at)
    VALUES (${unitId}, 'current', ${image}, ${imageDigest}, ${build?.id ?? null}, ${ref},
      ${moved.deploy}, ${since})
  `;
});

/** Makes the previous image and its source the current ones. Nothing is left to undo after it. */
export const restorePrevious = Effect.fn("UnitSources.restorePrevious")(function* (
  unitId: Ids.UnitId,
  deploy: Ids.OperationId,
  now: number,
) {
  const sql = yield* WriteSql;
  yield* sql`DELETE FROM unit_source WHERE unit_id = ${unitId} AND place = 'current'`;
  yield* sql`
    UPDATE unit_source SET place = 'current', deployed_at = ${now}, deploy_id = ${deploy}
    WHERE unit_id = ${unitId}
  `;
});

const DeployRow = Schema.Struct({
  ...Sources.UnitDeploy.fields,
  undo: Schema.BooleanFromBit,
  upToDate: Schema.BooleanFromBit,
  startedAt: Schema.DateTimeUtcFromMillis,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
});

/** The deploy that is under way, or else the last one. */
const latestDeploy = (unit: Ids.UnitId) =>
  ReadSql.use((sql) => {
    const newest = (which: string) => sql`(
      SELECT id FROM operation
      WHERE scope = ${Access.unitScope(unit)} AND kind = ${OperationSteps.DEPLOY_KIND}
        AND ${sql.literal(which)}
      ORDER BY created_at DESC, id DESC LIMIT 1
    )`;
    const step = (tag: OperationSteps.Tag, holds: string) => sql`EXISTS (
      SELECT 1 FROM operation_step s
      WHERE s.operation_id = o.id AND s.tag = ${tag} AND ${sql.literal(holds)}
    )`;
    return sql`
      SELECT o.id AS "operationId", b.id AS "buildId", b.commit_sha AS "commit",
        CASE WHEN o.state <> 'running' THEN o.state
          WHEN ${step(OperationSteps.BUILD.turn, "s.state <> 'done'")} THEN 'waiting'
          WHEN b.id IS NOT NULL AND b.outcome IS NULL THEN 'building'
          ELSE 'deploying' END AS state,
        coalesce(json_extract(o.input_json, '$.input.undo'), 0) AS undo,
        ${step(OperationSteps.UNIT.deploy, "json_extract(s.checkpoint_json, '$.state.upToDate')")}
          AS "upToDate",
        coalesce(b.error, o.error) AS error, o.created_at AS "startedAt",
        o.finished_at AS "finishedAt"
      FROM operation o LEFT JOIN build b ON b.operation_id = o.id
      WHERE o.id = coalesce(${newest("finished_at IS NULL")}, ${newest("1 = 1")})
    `.pipe(Rows.oneOption(DeployRow), Effect.map(Option.getOrNull));
  });

/** What the server's container runs until the restart that puts it on `current`. */
const behind = (unit: Ids.UnitId, current: Row) =>
  ReadSql.use((sql) =>
    sql`
      SELECT s.image_ref AS image, s.image_digest AS "imageDigest", b.id AS "buildId", b.ref,
        b.commit_sha AS "commit", s.created_at AS "deployedAt"
      FROM unit u JOIN effective_spec s ON s.id = u.applied_spec_id
      LEFT JOIN build b ON b.id = substr(s.image_ref, length('alloco.local/build:') + 1)
      WHERE u.id = ${unit} AND ${sql.in("u.observed_state", [...CONTAINED])}
        AND (s.image_ref, s.image_digest) <> (${current.image}, ${current.imageDigest})
    `.pipe(Rows.oneOption(ReleaseRow), Effect.map(Option.getOrNull)),
  );

const sourceOf = (
  { image, buildId, follows: ref, repository, context, dockerfile, integrationId }: Row,
  recipeRevisionId: Ids.RecipeRevisionId | null,
): Sources.UnitSource | null => {
  if (recipeRevisionId !== null) return { kind: "recipe", recipeRevisionId };
  if (buildId === null) return { kind: "image", image };
  return repository === null || ref === null || context === null || dockerfile === null
    ? null
    : { kind: "git", repository, ref, context, dockerfile, integrationId };
};

export const view = Effect.fn("UnitSources.view")(function* (
  unit: Ids.UnitId,
  recipeRevisionId: Ids.RecipeRevisionId | null,
) {
  const { current, previous } = yield* read(unit);
  const shown: Sources.UnitSourceView = {
    source: current === null ? null : sourceOf(current, recipeRevisionId),
    current: current === null ? null : releaseOf(current),
    running: current === null ? null : yield* behind(unit, current),
    previous: previous === null || recipeRevisionId !== null ? null : releaseOf(previous),
    deploy: yield* latestDeploy(unit),
  };
  return shown;
});
