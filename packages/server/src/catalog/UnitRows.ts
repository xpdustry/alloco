import { Access, Builds, Catalog, Events, FileMode, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { checkedBy } from "#recipes/RecipeRevisions.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import * as UnitConfig from "./UnitConfig.ts";

const MiB = 1024 * 1024;

const SavedProcess = Schema.Struct({
  image: Schema.String,
  user: Schema.Struct({ uid: Runtime.ContainerUid, gid: Runtime.ContainerGid }),
  userFromImage: Schema.optionalKey(Schema.Literal(true)),
  entrypoint: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  cmd: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  workingDir: Schema.optionalKey(Schema.String),
  console: Schema.optionalKey(Schema.Boolean),
  stopGraceSeconds: Schema.optionalKey(Schema.Int),
  tmpfs: Schema.Struct({
    path: Schema.String,
    sizeBytes: Schema.Int,
    mode: Schema.optionalKey(Schema.Int),
  }).pipe(Schema.Array, Schema.optionalKey),
  capAdd: Catalog.UnitCapability.pipe(Schema.Array, Schema.optionalKey),
  shmSizeBytes: Schema.optionalKey(Schema.Int),
  readiness: Schema.optionalKey(Catalog.UnitReadiness),
});

const ReadyProbe = Schema.Struct({ at: Schema.Int, ok: Schema.Boolean, detail: Schema.String });

const UnitRow = Schema.Struct({
  id: Ids.UnitId,
  project_id: Ids.ProjectId,
  organisation_id: Ids.OrgId,
  name: Schema.String,
  kind: Catalog.UnitKind,
  recipe_id: Schema.NullOr(Ids.RecipeId),
  bridge_ip: Schema.String,
  limits_json: Schema.fromJsonString(Catalog.UnitLimits),
  wanted_state: Catalog.WantedState,
  observed_state: Schema.NullOr(Events.UnitState),
  observed_cause: Schema.NullOr(Schema.String),
  observed_run_id: Schema.NullOr(Ids.RunId),
  run_started_at: Schema.NullOr(Schema.Int),
  run_ready_at: Schema.NullOr(Schema.Int),
  run_ready_late_at: Schema.NullOr(Schema.Int),
  deploy_id: Schema.NullOr(Ids.OperationId),
  run_ready_probe: Schema.NullOr(Schema.fromJsonString(ReadyProbe)),
  observed_at: Schema.NullOr(Schema.Int),
  observed_unconfirmed: Schema.Int,
  spec_json: SavedProcess.pipe(Schema.fromJsonString, Schema.NullOr),
  image_digest: Schema.NullOr(Schema.String),
  recipe_revision_id: Schema.NullOr(Ids.RecipeRevisionId),
  applied_config: Schema.NullOr(Schema.String),
  applied_console: Schema.NullOr(Schema.Literals([0, 1])),
  setup_id: Schema.NullOr(Ids.OperationId),
  setup_state: Schema.NullOr(Events.OperationState),
  setup_error: Schema.NullOr(Schema.String),
  setup_at: Schema.NullOr(Schema.Int),
  revision: Schema.Int,
  created_at: Schema.Int,
});
const MountRow = Schema.Struct({
  unit_id: Ids.UnitId,
  volume_id: Ids.VolumeId,
  volume_name: Schema.String,
  target: Schema.String,
  read_only: Schema.Literals([0, 1]),
});
const EdgeRow = Schema.Struct({ unit_id: Ids.UnitId, starts_after_unit_id: Ids.UnitId });
const PortRow = Schema.Struct({
  id: Ids.PortId,
  unit_id: Ids.UnitId,
  container_port: Schema.Int,
  protocol: Catalog.Protocol,
  http: Schema.Literals([0, 1]),
  host_port: Schema.NullOr(Schema.Int),
  created_at: Schema.Int,
});

export interface Located {
  readonly unit: Catalog.Unit & { readonly config: Catalog.UnitConfig };
  readonly organisationId: Ids.OrgId;
  /** True after a restart before the engine has been inspected (`observedState` is reported as `null`). */
  readonly unconfirmed: boolean;
}

const UNCONFIRMED_CAUSE = "Not read from the engine since alloco started.";

/** Redacts `config` and `setup.error` for callers lacking `config.read`. */
export const withoutConfig = (unit: Catalog.Unit): Catalog.Unit => ({
  ...unit,
  setup: unit.setup === null ? null : { ...unit.setup, error: null },
  config: null,
});

const SETUP_RUNS = ["unit.install", "unit.reinstall"];

const setupOf = (row: typeof UnitRow.Type): Catalog.UnitSetup | null =>
  row.setup_id === null || row.setup_state === null || row.setup_at === null
    ? null
    : {
        operationId: row.setup_id,
        state: row.setup_state,
        error: row.setup_error,
        at: DateTime.makeUnsafe(row.setup_at),
      };

/** A run is ready while alloco knows it runs; an unconfirmed one says nothing either way. */
const readinessOf = (
  row: typeof UnitRow.Type,
): Pick<Catalog.UnitRuntime, "ready" | "readyAt" | "readyLate" | "readinessProbe"> => {
  const runs = row.observed_unconfirmed === 0 && row.observed_state === "running";
  const probe = row.run_ready_probe;
  return {
    ready: runs && row.run_ready_at !== null,
    readyAt: runs && row.run_ready_at !== null ? DateTime.makeUnsafe(row.run_ready_at) : null,
    readyLate: runs && row.run_ready_at === null && row.run_ready_late_at !== null,
    readinessProbe:
      !runs || probe === null
        ? null
        : { at: DateTime.makeUnsafe(probe.at), ok: probe.ok, detail: probe.detail },
  };
};

export type ProcessSpec = Omit<typeof SavedProcess.Type, "user"> & {
  readonly user?: (typeof SavedProcess.Type)["user"] | undefined;
};

const BUILT_IMAGE = `${Builds.BUILT_IMAGE_REPOSITORY}:`;
const isBuildId = Schema.is(Ids.BuildId);

const buildOf = (image: string) => {
  const id = image.startsWith(BUILT_IMAGE) ? image.slice(BUILT_IMAGE.length) : null;
  return id !== null && isBuildId(id) ? id : null;
};

const RUNNING: Catalog.UnitReadiness = { type: "running" };

/** A saved process as the wire's `ProcessInput` fields, defaults spelled out. */
const processView = (spec: ProcessSpec) => ({
  image: spec.image,
  buildId: buildOf(spec.image),
  user: spec.user === undefined || spec.userFromImage === true ? null : spec.user,
  entrypoint: spec.entrypoint ?? null,
  cmd: spec.cmd ?? null,
  workingDir: spec.workingDir ?? null,
  console: spec.console ?? false,
  stopGraceSeconds: spec.stopGraceSeconds ?? null,
  tmpfs: Arr.map(spec.tmpfs ?? [], (entry) => ({
    path: entry.path,
    sizeMiB: Math.max(1, Math.round(entry.sizeBytes / MiB)),
    mode:
      entry.mode !== undefined && FileMode.isTmpfsMode(entry.mode)
        ? FileMode.tmpfsToOctal(entry.mode)
        : "1777",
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

const processOf = (
  row: typeof UnitRow.Type,
  readiness: Catalog.UnitReadiness,
): Catalog.UnitProcess | null => {
  if (row.spec_json === null || row.image_digest === null) return null;
  const { user, ...view } = processView(row.spec_json);
  return { ...view, user, imageDigest: row.image_digest, runsAs: row.spec_json.user, readiness };
};

/** What each unit's runs are checked by, a recipe revision read once however many units pin it. */
const checksOf = Effect.fn("UnitRows.checksOf")(function* (
  rows: ReadonlyArray<typeof UnitRow.Type>,
) {
  const pinned = new Map<Ids.RecipeRevisionId, Catalog.UnitReadiness>();
  const found = new Map<Ids.UnitId, Catalog.UnitReadiness>();
  for (const row of rows) {
    const saved = row.spec_json?.readiness;
    const revision = row.recipe_revision_id;
    if (saved !== undefined || revision === null) {
      found.set(row.id, saved ?? RUNNING);
      continue;
    }
    const check =
      pinned.get(revision) ?? (yield* checkedBy({ readiness: null, recipeRevisionId: revision }));
    pinned.set(revision, check);
    found.set(row.id, check);
  }
  return found;
});

const mountsOf = (units: ReadonlyArray<Ids.UnitId>) =>
  units.length === 0
    ? Effect.succeed([])
    : ReadSql.use((sql) =>
        sql`
          SELECT m.unit_id, m.volume_id, v.name AS volume_name, m.target, m.read_only
          FROM mount m JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
          WHERE ${sql.in("m.unit_id", units)} ORDER BY m.target
        `.pipe(Rows.all(MountRow)),
      );

export const edges = ReadSql.use((sql) =>
  sql`
    SELECT d.unit_id, d.starts_after_unit_id FROM unit_dependency d
    JOIN unit u ON u.id = d.unit_id AND u.deleted_at IS NULL
    JOIN unit a ON a.id = d.starts_after_unit_id AND a.deleted_at IS NULL
  `.pipe(
    Rows.all(EdgeRow),
    Effect.map(Arr.map((row) => [row.unit_id, row.starts_after_unit_id] as const)),
  ),
);

export const CONTAINED: ReadonlySet<string> = new Set(["starting", "running", "stopping"]);

const IN_SYNC: UnitConfig.Difference = { reasons: [], notes: [] };

const differenceOf = Effect.fnUntraced(function* (unitId: Ids.UnitId, applied: string) {
  const difference = yield* UnitConfig.compare(unitId, applied);
  // Limits an operation is still applying have not failed.
  if (
    !difference.reasons.includes("limits_live_failed") ||
    !(yield* UnitConfig.applyingLimits(unitId))
  ) {
    return difference;
  }
  return {
    ...difference,
    reasons: Arr.filter(difference.reasons, (reason) => reason !== "limits_live_failed"),
  };
});

const differences = Effect.fn("UnitRows.differences")(function* (
  rows: ReadonlyArray<typeof UnitRow.Type>,
) {
  const found = new Map<Ids.UnitId, UnitConfig.Difference>();
  for (const row of rows) {
    if (row.applied_config === null || row.observed_state === null) continue;
    if (!CONTAINED.has(row.observed_state)) continue;
    const difference = yield* differenceOf(row.id, row.applied_config);
    found.set(row.id, difference);
  }
  return found;
});

const restartOf = ({ reasons, notes }: UnitConfig.Difference) => ({
  pendingRestart: reasons.length > 0,
  pendingRestartReasons: reasons,
  restartNotes: notes,
});

const setupJoin = (sql: Query) => sql`
    LEFT JOIN operation c ON c.scope = 'unit:' || u.id AND c.kind = 'unit.create'
      AND c.state <> 'done' AND u.observed_run_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM operation l
        WHERE l.scope = c.scope AND l.created_at >= c.created_at AND l.state = 'done'
          AND ${sql.in("l.kind", SETUP_RUNS)}
      )
`;

const FleetRow = Schema.Struct(
  Struct.pick(UnitRow.fields, [
    "id",
    "project_id",
    "name",
    "kind",
    "recipe_id",
    "limits_json",
    "wanted_state",
    "observed_state",
    "observed_cause",
    "observed_run_id",
    "observed_unconfirmed",
    "setup_state",
  ]),
);

const summaryOf = (row: typeof FleetRow.Type) => ({
  id: row.id,
  projectId: row.project_id,
  name: row.name,
  kind: row.kind,
  recipeId: row.recipe_id,
  limits: row.limits_json,
  wantedState: row.wanted_state,
  observedState: row.observed_unconfirmed === 1 ? null : (row.observed_state ?? "stopped"),
});

const runOf = (row: typeof FleetRow.Type) => ({
  cause: row.observed_unconfirmed === 1 ? UNCONFIRMED_CAUSE : row.observed_cause,
  runId: row.observed_run_id,
});

export const fleetUnits = Effect.fn("UnitRows.fleetUnits")(function* (org: Ids.OrgId) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT u.id, u.project_id, u.name, u.kind, u.recipe_id, u.limits_json, u.wanted_state,
      u.observed_state, u.observed_cause, u.observed_run_id, u.observed_unconfirmed, c.state AS setup_state
    FROM unit u JOIN project p ON p.id = u.project_id
    ${setupJoin(sql)}
    WHERE p.organisation_id = ${org} AND p.deleted_at IS NULL AND u.deleted_at IS NULL
    ORDER BY u.name
  `.pipe(Rows.all(FleetRow));
  return Arr.map(rows, (row) => ({
    ...summaryOf(row),
    setup: row.setup_state === null ? null : { state: row.setup_state },
    runtime: runOf(row),
  }));
});

export const selectUnits = Effect.fn("UnitRows.selectUnits")(function* (
  where: ReturnType<Query["and"]>,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT u.id, u.project_id, p.organisation_id, u.name, u.kind, u.recipe_id, u.bridge_ip,
      u.limits_json, u.wanted_state, u.observed_state, u.observed_cause, u.observed_run_id,
      r.started_at AS run_started_at, r.ready_at AS run_ready_at,
      r.ready_late_at AS run_ready_late_at, src.deploy_id,
      r.ready_probe_json AS run_ready_probe, u.observed_at, u.observed_unconfirmed, s.spec_json, s.image_digest, s.recipe_revision_id,
      u.applied_config,
      CASE WHEN ${sql.in("u.observed_state", [...CONTAINED])}
        AND u.observed_unconfirmed = 0 AND applied.id IS NOT NULL
        THEN coalesce(json_extract(applied.spec_json, '$.console'), 0) END AS applied_console,
      c.id AS setup_id, c.state AS setup_state, c.error AS setup_error,
      coalesce(c.finished_at, c.created_at) AS setup_at, u.revision, u.created_at
    FROM unit u JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
    LEFT JOIN effective_spec s ON s.id = coalesce(u.desired_spec_id, u.applied_spec_id)
    LEFT JOIN effective_spec applied ON applied.id = u.applied_spec_id
    LEFT JOIN run r ON r.id = u.observed_run_id
    LEFT JOIN unit_source src ON src.unit_id = u.id AND src.place = 'current'
    ${setupJoin(sql)}
    WHERE u.deleted_at IS NULL AND ${where} ORDER BY u.name
  `.pipe(Rows.all(UnitRow));
  const all = yield* edges;
  const mounts = yield* mountsOf(Arr.map(rows, (row) => row.id));
  const found = yield* differences(rows);
  const checks = yield* checksOf(rows);
  return Arr.map(rows, (row): Located => ({
    organisationId: row.organisation_id,
    unconfirmed: row.observed_unconfirmed === 1,
    unit: {
      ...summaryOf(row),
      bridgeIp: row.bridge_ip,
      setup: setupOf(row),
      runtime: {
        ...(row.applied_console === null ? {} : { console: row.applied_console === 1 }),
        ...runOf(row),
        startedAt: row.run_started_at === null ? null : DateTime.makeUnsafe(row.run_started_at),
        observedAt: row.observed_at === null ? null : DateTime.makeUnsafe(row.observed_at),
        ...readinessOf(row),
        deployId: row.deploy_id,
      },
      config: {
        process: processOf(row, checks.get(row.id) ?? RUNNING),
        pinnedRecipeRevisionId: row.recipe_revision_id,
        mounts: Arr.map(
          Arr.filter(mounts, (mount) => mount.unit_id === row.id),
          (mount) => ({
            volumeId: mount.volume_id,
            volumeName: mount.volume_name,
            target: mount.target,
            readOnly: mount.read_only === 1,
          }),
        ),
        ...restartOf(found.get(row.id) ?? IN_SYNC),
      },
      startsAfter: Arr.map(
        Arr.filter(all, ([unit]) => unit === row.id),
        ([, after]) => after,
      ),
      revision: row.revision,
      createdAt: DateTime.makeUnsafe(row.created_at),
    },
  }));
});

export const fetchUnit = (id: Ids.UnitId) =>
  ReadSql.use((sql) => selectUnits(sql.and([sql`u.id = ${id}`]))).pipe(
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
  );

export const selectPorts = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
    SELECT p.id, p.unit_id, p.container_port, p.protocol, p.http, c.host_port, p.created_at
    FROM unit_port p LEFT JOIN port_claim c ON c.port_id = p.id
    WHERE p.unit_id = ${unit} ORDER BY p.container_port, p.protocol
  `.pipe(
      Rows.all(PortRow),
      Effect.map(
        Arr.map((row): Catalog.UnitPort => ({
          id: row.id,
          unitId: row.unit_id,
          containerPort: row.container_port,
          protocol: row.protocol,
          http: row.http === 1,
          hostPort: row.host_port,
          createdAt: DateTime.makeUnsafe(row.created_at),
        })),
      ),
    ),
  );

export const unitIn = (scope: Access.TenantScope) => {
  const place = Access.parseScope(scope);
  return place.kind === "unit"
    ? Effect.succeed(place.id)
    : Effect.fail(NotFound.make({ resource: scope }));
};
