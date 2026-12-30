import { Access, Builds, Catalog, Events, FileMode, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import type { Viewer } from "#access/Authorizer.ts";
import { checkedByRecipe, recipesAt } from "#recipes/RecipeRevisions.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import * as UnitConfig from "./UnitConfig.ts";

const MiB = 1024 * 1024;

const Id = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const TmpfsMode = Schema.Int.pipe(Schema.refine(FileMode.isTmpfsMode));

export const UnitSpec = Schema.Struct({
  /** Original image reference resolved to `image_digest`. */
  image: Schema.String,
  user: Schema.Struct({ uid: Runtime.ContainerUid, gid: Runtime.ContainerGid }),
  /** True when `user` was resolved from the image rather than explicitly configured. */
  userFromImage: Schema.optionalKey(Schema.Literal(true)),
  groupAdd: Id.pipe(Schema.Array, Schema.optionalKey),
  capAdd: Catalog.UnitCapability.pipe(Schema.Array, Schema.optionalKey),
  entrypoint: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  cmd: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  workingDir: Schema.optionalKey(Schema.String),
  /** Fixed process environment overrides (e.g. a recipe's `JAVA_HOME`), applied over unit variables. */
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  tmpfs: Schema.Struct({
    path: Schema.String,
    sizeBytes: Id,
    mode: Schema.optionalKey(TmpfsMode),
  }).pipe(Schema.Array, Schema.optionalKey),
  shmSizeBytes: Schema.optionalKey(Id),
  console: Schema.optionalKey(Schema.Boolean),
  stopGraceSeconds: Schema.optionalKey(Id),
  /** A recipe's stop signal; the image's own without one. */
  stopSignal: Schema.optionalKey(Schema.String),
  /** IPv6 off inside the container, for a server that listens on IPv4 only. Only ever `true`. */
  ipv4Only: Schema.optionalKey(Schema.Literal(true)),
  readiness: Schema.optionalKey(Catalog.UnitReadiness),
});
export type UnitSpec = typeof UnitSpec.Type;

const FleetRow = Schema.Struct({
  ...Struct.pick(Catalog.Unit.fields, [
    "id",
    "projectId",
    "name",
    "kind",
    "recipeId",
    "wantedState",
  ]),
  limits: Schema.fromJsonString(Catalog.UnitLimits),
  observedState: Schema.NullOr(Events.UnitState),
  cause: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Ids.RunId),
  setup: Schema.NullOr(Schema.fromJsonString(Schema.Struct({ state: Events.OperationState }))),
  startsAfter: Schema.fromJsonString(Schema.Array(Ids.UnitId)),
});

const Millis = Schema.DateTimeUtcFromMillis;

const UnitRow = Schema.Struct({
  ...FleetRow.fields,
  ...Struct.pick(Catalog.Unit.fields, ["bridgeIp", "revision"]),
  organisationId: Ids.OrgId,
  unconfirmed: Schema.BooleanFromBit,
  appliedConsole: Schema.NullOr(Schema.BooleanFromBit),
  startedAt: Schema.NullOr(Millis),
  readyAt: Schema.NullOr(Millis),
  readyLate: Schema.BooleanFromBit,
  deployId: Schema.NullOr(Ids.OperationId),
  probe: Schema.NullOr(
    Schema.fromJsonString(Schema.Struct({ at: Millis, ok: Schema.Boolean, detail: Schema.String })),
  ),
  observedAt: Schema.NullOr(Millis),
  spec: Schema.NullOr(Schema.fromJsonString(UnitSpec)),
  imageDigest: Schema.NullOr(Schema.String),
  rollbackSeconds: Schema.NullOr(Schema.Int),
  rollbackBackups: Schema.BooleanFromBit,
  pinnedRecipeRevisionId: Schema.NullOr(Ids.RecipeRevisionId),
  appliedConfig: Schema.NullOr(Schema.String),
  setup: Schema.NullOr(
    Schema.fromJsonString(Schema.Struct({ ...Catalog.UnitSetup.fields, at: Millis })),
  ),
  mounts: Schema.fromJsonString(
    Schema.Array(Schema.Struct({ ...Catalog.UnitMount.fields, readOnly: Schema.BooleanFromBit })),
  ),
  createdAt: Millis,
});

export interface Located {
  readonly unit: Catalog.Unit & { readonly config: Catalog.UnitConfig };
  readonly organisationId: Ids.OrgId;
  /** True after a restart until the engine is read again: `observedState` is `null` till then. */
  readonly unconfirmed: boolean;
}

/** `unit` for a caller without `config.read`. */
export const withoutConfig = (unit: Catalog.Unit): Catalog.Unit => ({
  ...unit,
  setup: unit.setup === null ? null : { ...unit.setup, error: null },
  config: null,
});

export type ProcessSpec = Omit<UnitSpec, "user"> & {
  readonly user?: UnitSpec["user"] | undefined;
};

const BUILT_IMAGE = `${Builds.BUILT_IMAGE_REPOSITORY}:`;
const isBuildId = Schema.is(Ids.BuildId);

const buildOf = (image: string) => {
  const id = image.startsWith(BUILT_IMAGE) ? image.slice(BUILT_IMAGE.length) : null;
  return id !== null && isBuildId(id) ? id : null;
};

const RUNNING: Catalog.UnitReadiness = { type: "running" };

/** A saved process in the API's words, defaults spelled out. */
const processView = (spec: ProcessSpec) => ({
  image: spec.image,
  buildId: buildOf(spec.image),
  user: spec.user === undefined || spec.userFromImage === true ? null : spec.user,
  entrypoint: spec.entrypoint ?? null,
  cmd: spec.cmd ?? null,
  workingDir: spec.workingDir ?? null,
  console: spec.console ?? false,
  stopGraceSeconds: spec.stopGraceSeconds ?? null,
  tmpfs: (spec.tmpfs ?? []).map(({ mode, path, sizeBytes }) => ({
    path,
    sizeMiB: Math.max(1, Math.round(sizeBytes / MiB)),
    mode: mode === undefined ? "1777" : FileMode.tmpfsToOctal(mode),
  })),
  capAdd: spec.capAdd ?? [],
  shmSizeBytes: spec.shmSizeBytes ?? null,
  readiness: spec.readiness ?? RUNNING,
});

/**
 * A saved process as the input that writes the same spec back: what the spec leaves to a default
 * stays unsaid, so merging an edit over it changes only what the edit names.
 */
export const processInput = (spec: ProcessSpec): Catalog.ProcessInput => {
  const view = processView(spec);
  return {
    ...Struct.omit(view, ["console", "tmpfs", "readiness"]),
    ...(spec.console === undefined ? {} : { console: spec.console }),
    ...(spec.readiness === undefined ? {} : { readiness: spec.readiness }),
    tmpfs: Arr.zipWith(spec.tmpfs ?? [], view.tmpfs, (entry, shown) =>
      entry.mode === undefined ? Struct.omit(shown, ["mode"]) : shown,
    ),
  };
};

export const sameProcess = (a: ProcessSpec, b: ProcessSpec) =>
  Equal.equals(processView(a), processView(b));

/** The check a run of each of `rows` must pass: its own, else its recipe's. */
const readReadiness = Effect.fnUntraced(function* (rows: ReadonlyArray<typeof UnitRow.Type>) {
  const recipes = yield* recipesAt(
    rows.flatMap(({ pinnedRecipeRevisionId: revision, spec }) =>
      revision === null || spec?.readiness !== undefined ? [] : [revision],
    ),
  );
  return ({ pinnedRecipeRevisionId: revision, spec }: typeof UnitRow.Type) =>
    spec?.readiness ?? checkedByRecipe(revision === null ? undefined : recipes.get(revision));
});

const EdgeRow = Schema.Struct({ unit: Ids.UnitId, after: Ids.UnitId });

/** Every unit with one it starts after. */
export const edges = ReadSql.use((sql) =>
  sql`
    SELECT d.unit_id AS unit, d.starts_after_unit_id AS after FROM unit_dependency d
    JOIN unit u ON u.id = d.unit_id AND u.deleted_at IS NULL
    JOIN unit a ON a.id = d.starts_after_unit_id AND a.deleted_at IS NULL
  `.pipe(Rows.all(EdgeRow), Effect.map(Arr.map(({ after, unit }) => [unit, after] as const))),
);

const CONTAINED_STATES = ["starting", "running", "stopping"] as const;
export const CONTAINED: ReadonlySet<string> = new Set(CONTAINED_STATES);

const NOTHING_PENDING: UnitConfig.Pending = { reasons: [], notes: [] };

/** What a restart would change in the container of each of `rows` that has one. */
const readPending = Effect.fn("UnitRows.readPending")(function* (
  rows: ReadonlyArray<typeof UnitRow.Type>,
) {
  const pending = yield* UnitConfig.compare(
    new Map(
      rows.flatMap(({ appliedConfig, id, observedState }) =>
        appliedConfig === null || !CONTAINED.has(observedState ?? "")
          ? []
          : [[id, appliedConfig] as const],
      ),
    ),
  );
  const behind = Array.from(pending).flatMap(([id, { reasons }]) =>
    reasons.includes("limits_live_failed") ? [id] : [],
  );
  // Limits an operation is still applying have not failed.
  const applying = yield* UnitConfig.applyingLimits(behind);
  return ({ id }: typeof UnitRow.Type): UnitConfig.Pending => {
    const { notes, reasons } = pending.get(id) ?? NOTHING_PENDING;
    return {
      notes,
      reasons: applying.has(id)
        ? reasons.filter((reason) => reason !== "limits_live_failed")
        : reasons,
    };
  };
});

/** What every list of units shows; `setup` is the creation that has not succeeded yet. */
const fleetColumns = (sql: Query) => sql`
  u.id, u.project_id AS projectId, u.name, u.kind, u.recipe_id AS recipeId,
  u.wanted_state AS wantedState, u.limits_json AS limits,
  CASE WHEN u.observed_unconfirmed = 0 THEN coalesce(u.observed_state, 'stopped') END
    AS observedState,
  CASE WHEN u.observed_unconfirmed = 0 THEN u.observed_cause
    ELSE 'Not read from the engine since alloco started.' END AS cause,
  u.observed_run_id AS runId,
  (SELECT json_object('operationId', c.id, 'state', c.state, 'error', c.error,
      'at', coalesce(c.finished_at, c.created_at))
    FROM operation c
    WHERE c.scope = 'unit:' || u.id AND c.kind = 'unit.create' AND c.state <> 'done'
      AND u.observed_run_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM operation l
        WHERE l.scope = c.scope AND l.created_at >= c.created_at AND l.state = 'done'
          AND l.kind IN ('unit.install', 'unit.reinstall')
      )) AS setup,
  (SELECT json_group_array(a.id) FROM unit_dependency d
    JOIN unit a ON a.id = d.starts_after_unit_id AND a.deleted_at IS NULL
    WHERE d.unit_id = u.id) AS startsAfter`;

export const fleetUnits = Effect.fn("UnitRows.fleetUnits")(function* (
  orgs: ReadonlyArray<Ids.OrgId>,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT ${fleetColumns(sql)} FROM unit u JOIN project p ON p.id = u.project_id
    WHERE ${sql.in("p.organisation_id", orgs)} AND p.deleted_at IS NULL AND u.deleted_at IS NULL
    ORDER BY u.name
  `.pipe(Rows.all(FleetRow));
  return rows.map(({ cause, runId, ...unit }) => ({ ...unit, runtime: { cause, runId } }));
});

const locatedOf = (
  row: typeof UnitRow.Type,
  readiness: Catalog.UnitReadiness,
  { notes, reasons }: UnitConfig.Pending,
) => {
  const { imageDigest, probe, spec } = row;
  // A run is ready while alloco knows it runs; an unconfirmed one says nothing either way.
  const runs = row.observedState === "running";
  const readyAt = runs ? row.readyAt : null;
  const located: Located = {
    organisationId: row.organisationId,
    unconfirmed: row.unconfirmed,
    unit: {
      ...Struct.pick(row, [
        "id",
        "projectId",
        "name",
        "kind",
        "recipeId",
        "bridgeIp",
        "limits",
        "wantedState",
        "observedState",
        "setup",
        "startsAfter",
        "revision",
        "createdAt",
      ]),
      runtime: {
        ...(row.appliedConsole === null ? {} : { console: row.appliedConsole }),
        ...Struct.pick(row, ["cause", "runId", "startedAt", "observedAt", "deployId"]),
        ready: readyAt !== null,
        readyAt,
        readyLate: runs && readyAt === null && row.readyLate,
        readinessProbe: runs ? probe : null,
      },
      config: {
        process:
          spec === null || imageDigest === null
            ? null
            : { ...processView(spec), imageDigest, runsAs: spec.user, readiness },
        ...Struct.pick(row, ["pinnedRecipeRevisionId", "mounts"]),
        pendingRestart: reasons.length > 0,
        pendingRestartReasons: reasons,
        restartNotes: notes,
        rollback:
          row.rollbackSeconds === null
            ? null
            : { watchSeconds: row.rollbackSeconds, backups: row.rollbackBackups },
      },
    },
  };
  return located;
};

export const selectUnits = Effect.fn("UnitRows.selectUnits")(function* (
  where: ReturnType<Query["and"]>,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT ${fleetColumns(sql)}, p.organisation_id AS organisationId, u.bridge_ip AS bridgeIp,
      u.revision, u.rollback_watch_seconds AS rollbackSeconds,
      u.rollback_backups AS rollbackBackups, u.created_at AS createdAt, u.observed_at AS observedAt,
      u.observed_unconfirmed AS unconfirmed, u.applied_config AS appliedConfig,
      r.started_at AS startedAt, r.ready_at AS readyAt, r.ready_late_at IS NOT NULL AS readyLate,
      r.ready_probe_json AS probe, src.deploy_id AS deployId, s.spec_json AS spec,
      s.image_digest AS imageDigest, s.recipe_revision_id AS pinnedRecipeRevisionId,
      CASE WHEN u.observed_unconfirmed = 0 AND applied.id IS NOT NULL
        AND ${sql.in("u.observed_state", CONTAINED_STATES)}
        THEN coalesce(json_extract(applied.spec_json, '$.console'), 0) END AS appliedConsole,
      (SELECT json_group_array(json_object('volumeId', v.id, 'volumeName', v.name,
          'target', m.target, 'readOnly', m.read_only) ORDER BY m.target)
        FROM mount m JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
        WHERE m.unit_id = u.id) AS mounts
    FROM unit u JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
    LEFT JOIN effective_spec s ON s.id = coalesce(u.desired_spec_id, u.applied_spec_id)
    LEFT JOIN effective_spec applied ON applied.id = u.applied_spec_id
    LEFT JOIN run r ON r.id = u.observed_run_id
    LEFT JOIN unit_source src ON src.unit_id = u.id AND src.place = 'current'
    WHERE u.deleted_at IS NULL AND ${where} ORDER BY u.name
  `.pipe(Rows.all(UnitRow));
  const readinessOf = yield* readReadiness(rows);
  const pendingOf = yield* readPending(rows);
  return rows.map((row) => locatedOf(row, readinessOf(row), pendingOf(row)));
});

export const fetchUnit = (id: Ids.UnitId) =>
  ReadSql.use((sql) => selectUnits(sql.and([sql`u.id = ${id}`]))).pipe(
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
  );

const PortRow = Schema.Struct({
  ...Catalog.UnitPort.fields,
  http: Schema.BooleanFromBit,
  createdAt: Millis,
});

export const selectPorts = (units: ReadonlyArray<Ids.UnitId>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT p.id, p.unit_id AS unitId, p.container_port AS containerPort, p.protocol, p.http,
        c.host_port AS hostPort, p.created_at AS createdAt
      FROM unit_port p LEFT JOIN port_claim c ON c.port_id = p.id
      WHERE ${sql.in("p.unit_id", units)} ORDER BY p.unit_id, p.container_port, p.protocol
    `.pipe(Rows.all(PortRow)),
  );

/** The servers of `projects` whose network the caller may read. */
export const networksIn = Effect.fn("UnitRows.networksIn")(function* (
  viewer: Viewer,
  projects: ReadonlyArray<Ids.ProjectId>,
) {
  const sql = yield* ReadSql;
  const units = yield* sql`
    SELECT id FROM unit WHERE ${sql.in("project_id", projects)} AND deleted_at IS NULL
  `.pipe(Rows.all(Schema.Struct({ id: Ids.UnitId })));
  return [
    ...(yield* viewer.allowedUnits(
      "network.read",
      Arr.map(units, ({ id }) => id),
    )),
  ];
});

export const unitIn = (scope: Access.TenantScope) => {
  const place = Access.parseScope(scope);
  return place.kind === "unit"
    ? Effect.succeed(place.id)
    : Effect.fail(NotFound.make({ resource: scope }));
};
