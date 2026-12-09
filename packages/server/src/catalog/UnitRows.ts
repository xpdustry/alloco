import { Access, Builds, Catalog, Events, FileMode, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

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
});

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
  observed_at: Schema.NullOr(Schema.Int),
  observed_unconfirmed: Schema.Int,
  spec_json: SavedProcess.pipe(Schema.fromJsonString, Schema.NullOr),
  image_digest: Schema.NullOr(Schema.String),
  recipe_revision_id: Schema.NullOr(Ids.RecipeRevisionId),
  applied_config: Schema.NullOr(Schema.String),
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
  /** True after a restart before Docker has been inspected (`observedState` is reported as `null`). */
  readonly unconfirmed: boolean;
}

const UNCONFIRMED_CAUSE = "Not read from Docker since alloco started.";

const observedOf = (row: typeof UnitRow.Type): Events.UnitState | null =>
  row.observed_unconfirmed === 1 ? null : (row.observed_state ?? "stopped");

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

export type ProcessSpec = Omit<typeof SavedProcess.Type, "user"> & {
  readonly user?: (typeof SavedProcess.Type)["user"] | undefined;
};

const BUILT_IMAGE = `${Builds.BUILT_IMAGE_REPOSITORY}:`;
const isBuildId = Schema.is(Ids.BuildId);

const buildOf = (image: string) => {
  const id = image.startsWith(BUILT_IMAGE) ? image.slice(BUILT_IMAGE.length) : null;
  return id !== null && isBuildId(id) ? id : null;
};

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
});

export const sameProcess = (a: ProcessSpec, b: ProcessSpec) =>
  Equal.equals(processView(a), processView(b));

const processOf = (row: typeof UnitRow.Type): Catalog.UnitProcess | null => {
  if (row.spec_json === null || row.image_digest === null) return null;
  const { user, ...view } = processView(row.spec_json);
  return { ...view, user, imageDigest: row.image_digest, runsAs: row.spec_json.user };
};

const mountsOf = (units: ReadonlyArray<Ids.UnitId>) =>
  units.length === 0
    ? Effect.succeed([])
    : SqlClient.SqlClient.use((sql) =>
        sql`
          SELECT m.unit_id, m.volume_id, v.name AS volume_name, m.target, m.read_only
          FROM mount m JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
          WHERE ${sql.in("m.unit_id", units)} ORDER BY m.target
        `.pipe(Rows.all(MountRow)),
      );

export const edges = SqlClient.SqlClient.use((sql) =>
  sql`
    SELECT d.unit_id, d.starts_after_unit_id FROM unit_dependency d
    JOIN unit u ON u.id = d.unit_id AND u.deleted_at IS NULL
    JOIN unit a ON a.id = d.starts_after_unit_id AND a.deleted_at IS NULL
  `.pipe(
    Rows.all(EdgeRow),
    Effect.map(Arr.map((row) => [row.unit_id, row.starts_after_unit_id] as const)),
  ),
);

const CONTAINED: ReadonlySet<string> = new Set(["starting", "running", "stopping"]);

const pendingRestarts = Effect.fn("UnitRows.pendingRestarts")(function* (
  rows: ReadonlyArray<typeof UnitRow.Type>,
) {
  const running = Arr.filter(
    rows,
    (row) =>
      row.applied_config !== null &&
      row.observed_state !== null &&
      CONTAINED.has(row.observed_state),
  );
  const stale = yield* Effect.filter(
    running,
    (row) =>
      Effect.map(UnitConfig.fingerprint(row.id), (now) =>
        UnitConfig.behind(row.applied_config, now),
      ),
    { concurrency: 1 },
  );
  return new Set(Arr.map(stale, (row) => row.id));
});

export const selectUnits = Effect.fn("UnitRows.selectUnits")(function* (
  where: ReturnType<SqlClient.SqlClient["and"]>,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT u.id, u.project_id, p.organisation_id, u.name, u.kind, u.recipe_id, u.bridge_ip,
      u.limits_json, u.wanted_state, u.observed_state, u.observed_cause, u.observed_run_id,
      r.started_at AS run_started_at, u.observed_at, u.observed_unconfirmed, s.spec_json, s.image_digest, s.recipe_revision_id,
      u.applied_config, c.id AS setup_id, c.state AS setup_state, c.error AS setup_error,
      coalesce(c.finished_at, c.created_at) AS setup_at, u.revision, u.created_at
    FROM unit u JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
    LEFT JOIN effective_spec s ON s.id = coalesce(u.desired_spec_id, u.applied_spec_id)
    LEFT JOIN run r ON r.id = u.observed_run_id
    LEFT JOIN operation c ON c.scope = 'unit:' || u.id AND c.kind = 'unit.create'
      AND c.state <> 'done' AND u.observed_run_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM operation l
        WHERE l.scope = c.scope AND l.created_at >= c.created_at AND l.state = 'done'
          AND ${sql.in("l.kind", SETUP_RUNS)}
      )
    WHERE u.deleted_at IS NULL AND ${where} ORDER BY u.name
  `.pipe(Rows.all(UnitRow));
  const all = yield* edges;
  const mounts = yield* mountsOf(Arr.map(rows, (row) => row.id));
  const pending = yield* pendingRestarts(rows);
  return Arr.map(rows, (row): Located => ({
    organisationId: row.organisation_id,
    unconfirmed: row.observed_unconfirmed === 1,
    unit: {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      kind: row.kind,
      recipeId: row.recipe_id,
      bridgeIp: row.bridge_ip,
      limits: row.limits_json,
      wantedState: row.wanted_state,
      observedState: observedOf(row),
      setup: setupOf(row),
      runtime: {
        cause: row.observed_unconfirmed === 1 ? UNCONFIRMED_CAUSE : row.observed_cause,
        runId: row.observed_run_id,
        startedAt: row.run_started_at === null ? null : DateTime.makeUnsafe(row.run_started_at),
        observedAt: row.observed_at === null ? null : DateTime.makeUnsafe(row.observed_at),
      },
      config: {
        process: processOf(row),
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
        pendingRestart: pending.has(row.id),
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
  SqlClient.SqlClient.use((sql) => selectUnits(sql.and([sql`u.id = ${id}`]))).pipe(
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
  );

export const selectPorts = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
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
