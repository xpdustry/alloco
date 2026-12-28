/**
 * SQLite reads and transactional commits for reconciler passes (runs, stop intents, observed state,
 * and history).
 */
import { Access, Catalog, Events, type HistoryVerbs, Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Deps from "#catalog/StartDependencyGraph.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { edges } from "#catalog/UnitRows.ts";
import * as Alerts from "#ops/AlertService.ts";
import * as Holds from "#ops/Holds.ts";
import * as Locks from "#ops/Locks.ts";
import { checkedBy } from "#recipes/RecipeRevisions.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as StartSettings from "../StartSettings.ts";
import { RunEndUnread } from "../UnitErrors.ts";
import { ENDED_CAUSE } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";

export interface UnitFacts {
  readonly unitId: Ids.UnitId;
  readonly projectId: Ids.ProjectId;
  readonly organisationId: Ids.OrgId;
  readonly desiredSpecId: Ids.SpecId | null;
  readonly appliedSpecId: Ids.SpecId | null;
  readonly appliedContainerId: string | null;
}

export interface UnitRow {
  readonly facts: UnitFacts;
  readonly name: string;
  readonly projectName: string;
  readonly organisationName: string;
  readonly bridgeIp: string;
  readonly subnet: string;
  readonly limits: Catalog.UnitLimits;
}

const UnitRowSchema = Schema.Struct({
  id: Ids.UnitId,
  project_id: Ids.ProjectId,
  organisation_id: Ids.OrgId,
  name: Schema.String,
  project_name: Schema.String,
  organisation_name: Schema.String,
  bridge_ip: Schema.String,
  subnet: Schema.String,
  limits_json: Schema.fromJsonString(Catalog.UnitLimits),
  desired_spec_id: Schema.NullOr(Ids.SpecId),
  applied_spec_id: Schema.NullOr(Ids.SpecId),
  applied_container_id: Schema.NullOr(Schema.String),
});

export const readUnit = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT u.id, u.project_id, p.organisation_id, u.name, p.name AS project_name,
        o.name AS organisation_name, u.bridge_ip, p.subnet, u.limits_json, u.desired_spec_id,
        u.applied_spec_id, u.applied_container_id
      FROM unit u JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
        JOIN organisation o ON o.id = p.organisation_id
      WHERE u.id = ${unitId} AND u.deleted_at IS NULL
    `.pipe(
      Rows.oneOption(UnitRowSchema),
      Effect.map(
        Option.map((row): UnitRow => ({
          facts: {
            unitId: row.id,
            projectId: row.project_id,
            organisationId: row.organisation_id,
            desiredSpecId: row.desired_spec_id,
            appliedSpecId: row.applied_spec_id,
            appliedContainerId: row.applied_container_id,
          },
          name: row.name,
          projectName: row.project_name,
          organisationName: row.organisation_name,
          bridgeIp: row.bridge_ip,
          subnet: row.subnet,
          limits: row.limits_json,
        })),
      ),
    ),
  );

const PublishedRow = Schema.Struct({ host_port: Schema.Int, protocol: Catalog.Protocol });

/** The host ports `unitId` publishes. */
export const publishedPorts = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT c.host_port, c.protocol FROM port_claim c JOIN unit_port p ON p.id = c.port_id
      WHERE p.unit_id = ${unitId} ORDER BY c.host_port, c.protocol
    `.pipe(Rows.all(PublishedRow)),
  );

/** What a spec says of its runs' readiness: the check it names, and the recipe it was made from. */
const SpecReadiness = {
  readiness: Schema.NullOr(Schema.fromJsonString(Catalog.UnitReadiness)),
  recipe_revision_id: Schema.NullOr(Ids.RecipeRevisionId),
};

const PassRow = Schema.Struct({
  incomplete: Schema.Int,
  wanted_state: Catalog.WantedState,
  observed_state: Schema.NullOr(Events.UnitState),
  observed_cause: Schema.NullOr(Schema.String),
  observed_unconfirmed: Schema.Int,
  applied_container_id: Schema.NullOr(Schema.String),
  applied_config: Schema.NullOr(Schema.String),
  bridge_ip: Schema.String,
  generation: Schema.Int,
  ...SpecReadiness,
  /** The saved spec, where it is not the applied one read above: `saves` says whether. */
  saves: Schema.Literals([0, 1]),
  saved_readiness: SpecReadiness.readiness,
  saved_recipe_revision_id: SpecReadiness.recipe_revision_id,
});

const ProbeRow = Schema.Struct({ at: Schema.Int, ok: Schema.Boolean, detail: Schema.String });
const encodeProbe = Schema.encodeEffect(Schema.fromJsonString(ProbeRow));

const OpenRunRow = Schema.Struct({
  id: Ids.RunId,
  container_id: Schema.String,
  generation: Schema.Int,
  started_at: Schema.Int,
  /** The engine's `StartedAt` in nanoseconds as decimal text (exceeds JS safe integer precision). */
  engine_started_at: Schema.String,
  ready_at: Schema.NullOr(Schema.Int),
  ready_by: Schema.NullOr(Schema.Int),
  ready_probe_json: Schema.NullOr(Schema.fromJsonString(ProbeRow)),
  first_seq: Schema.NullOr(Schema.Int),
});

const ClosedRunRow = Schema.Struct({
  exited_at: Schema.Int,
  cause: Schema.NullOr(
    Schema.Literals([
      "crash",
      "after OOM",
      "planned stop",
      "manual stop",
      "engine restart",
      "unknown",
    ]),
  ),
});

const IntentRow = Schema.Struct({
  container_id: Schema.String,
  reason: Schema.String,
  recorded_at: Schema.Int,
});

export interface Read {
  readonly rows: Decisions.Rows;
  readonly appliedContainerId: string | null;
  /** True when SQLite reported the unit running at boot and no pass has inspected the engine yet. */
  readonly unconfirmed: boolean;
  /** What the unit's runs are checked by, and where: its own address on its project's bridge. */
  readonly readiness: Catalog.UnitReadiness;
  readonly bridgeIp: string;
  /** The open run's first console line, if the run row knows it. */
  readonly firstSeq: number | null;
}

/** Every pass inspects the container anyway: this is how often one is made to look. */
const IMAGE_CHECK_EVERY_MS = 5000;
const CONSOLE_EVERY_MS = 2000;

/** How a readiness is checked and paced, with the node's wait where it does not set one. */
const pacingOf = (
  readiness: Catalog.UnitReadiness,
  settings: { readonly readyTimeoutSeconds: number },
): Decisions.Readiness => {
  const timeoutMs =
    1000 *
    (readiness.type === "running"
      ? settings.readyTimeoutSeconds
      : (readiness.timeoutSeconds ?? settings.readyTimeoutSeconds));
  switch (readiness.type) {
    case "running":
      return { kind: "running", intervalMs: 0, timeoutMs };
    case "docker":
      return { kind: "docker", intervalMs: IMAGE_CHECK_EVERY_MS, timeoutMs };
    case "console":
      return { kind: "probe", intervalMs: CONSOLE_EVERY_MS, timeoutMs };
    case "tcp":
    case "http":
      return {
        kind: "probe",
        intervalMs:
          1000 * (readiness.intervalSeconds ?? Catalog.READINESS_DEFAULTS.intervalSeconds),
        timeoutMs,
      };
  }
};

const DependencyRow = Schema.Struct({
  id: Ids.UnitId,
  wanted_state: Catalog.WantedState,
  observed_state: Schema.NullOr(Events.UnitState),
  ready_by: Schema.NullOr(Schema.Int),
});

/**
 * The units `unitId` starts after that have no ready run, each with the deadline its open run
 * recorded: those of its own organisation, and those shared with it. A deleted unit's edges go
 * with it (the `unit_retire` trigger).
 */
const unready = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT a.id, a.wanted_state, a.observed_state, (
          SELECT r.ready_by FROM run r WHERE r.unit_id = a.id AND r.exited_at IS NULL
          ORDER BY r.generation DESC LIMIT 1
        ) AS ready_by
      FROM unit_dependency d
      JOIN unit u ON u.id = d.unit_id
      JOIN project p ON p.id = u.project_id
      JOIN unit a ON a.id = d.starts_after_unit_id
      JOIN project ap ON ap.id = a.project_id AND ap.deleted_at IS NULL
      WHERE d.unit_id = ${unitId} AND NOT (
        coalesce(a.observed_state, 'new') = 'running' AND EXISTS (
          SELECT 1 FROM run r
          WHERE r.unit_id = a.id AND r.exited_at IS NULL AND r.ready_at IS NOT NULL
        )
      ) AND (
        ap.organisation_id = p.organisation_id OR EXISTS (
          SELECT 1 FROM share s
          WHERE s.revoked_at IS NULL AND s.receiving_organisation_id = p.organisation_id
            AND s.scope = 'unit:' || a.id
        )
      )
      ORDER BY a.id
    `.pipe(Rows.all(DependencyRow)),
  );

/** What the reconciler remembers of a unit's start, as a pass over a unit that starts after it sees it. */
export type StartOf = (unitId: Ids.UnitId) => {
  readonly readyBy: number | null;
  /** Since when an operation holds it paused: its deadline has not moved past that yet. */
  readonly pausedSince: number | null;
};

/**
 * Why each unready dependency still counts. One whose start has its turn is given up on at the
 * deadline that turn set: the one this process remembers, else the one its open run recorded. One
 * whose deadline an operation's pause holds still counts as queued: no clock runs for it. One that
 * already starts after `unitId` is left out: the catalog refuses such a cycle, and a
 * corrupted one must not keep both from starting.
 */
const blockersOf = Effect.fn("ReconcileRows.blockersOf")(function* (
  unitId: Ids.UnitId,
  startOf: StartOf,
  now: Decisions.Now,
) {
  const waited = yield* unready(unitId);
  if (waited.length === 0) return [];
  const all = yield* edges;
  return Arr.filterMap(waited, (dependency): Result.Result<Decisions.Blocker, void> => {
    if (Deps.wouldCreateCycle(all, unitId, [dependency.id]) !== undefined) return Result.failVoid;
    const recorded =
      dependency.ready_by === null ? null : now.mono + dependency.ready_by - now.wall;
    const start = startOf(dependency.id);
    const readyBy = start.readyBy ?? recorded;
    if (readyBy !== null && start.pausedSince !== null && start.pausedSince < readyBy) {
      return Result.succeed({ _tag: "queued", unitId: dependency.id });
    }
    if (readyBy !== null) {
      return Result.succeed({ _tag: "starting", unitId: dependency.id, readyBy });
    }
    const queued = dependency.wanted_state === "running" && dependency.observed_state === "waiting";
    return Result.succeed({ _tag: queued ? "queued" : "idle", unitId: dependency.id });
  });
});

const configPending = (unitId: Ids.UnitId, applied: string | null, wanted: boolean) =>
  wanted ? UnitConfig.behind(unitId, applied) : Effect.succeed(false);

export const waiting = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql`SELECT 1 FROM unit WHERE id = ${unitId} AND observed_state = 'waiting'`.values,
      (rows) => rows.length > 0,
    ),
  );

export const stoppedAs = (unitId: Ids.UnitId, wanted: "running" | "stopped" | null) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql`
        SELECT 1 FROM unit
        WHERE id = ${unitId} AND coalesce(observed_state, 'new') IN ('stopped', 'new')
          AND (${wanted} IS NULL OR wanted_state = ${wanted})
      `.values,
      (rows) => rows.length > 0,
    ),
  );

/** What the unit's runs are checked by: the spec its container was made from, else the saved one. */
export const readinessOf = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT json_extract(s.spec_json, '$.readiness') AS readiness, s.recipe_revision_id
      FROM unit u
      LEFT JOIN effective_spec s ON s.id = coalesce(u.applied_spec_id, u.desired_spec_id)
      WHERE u.id = ${unitId}
    `.pipe(
      Rows.oneOption(Schema.Struct(SpecReadiness)),
      Effect.flatMap((spec) =>
        checkedBy({
          readiness: Option.getOrNull(Option.map(spec, (row) => row.readiness)),
          recipeRevisionId: Option.getOrNull(Option.map(spec, (row) => row.recipe_revision_id)),
        }),
      ),
    ),
  );

export const heldForPass = (
  holder: Ids.OperationId | null,
  incomplete: boolean,
  wanted: Decisions.Rows["wanted"],
) => holder !== null || (incomplete && wanted === "running");

export const read = Effect.fn("ReconcileRows.read")(function* (
  unitId: Ids.UnitId,
  startOf: StartOf,
  now: Decisions.Now,
) {
  const sql = yield* ReadSql;
  const found = yield* sql`
    SELECT u.wanted_state, u.observed_state, u.observed_cause, u.observed_unconfirmed,
      EXISTS(SELECT 1 FROM mount m JOIN volume v ON v.id = m.volume_id
        WHERE m.unit_id = u.id AND v.interrupted_write IS NOT NULL) AS incomplete,
      u.applied_container_id, u.applied_config, u.bridge_ip,
      coalesce((SELECT max(generation) FROM run r WHERE r.unit_id = u.id), 0) AS generation,
      json_extract(s.spec_json, '$.readiness') AS readiness, s.recipe_revision_id,
      d.id IS NOT NULL AS saves, json_extract(d.spec_json, '$.readiness') AS saved_readiness,
      d.recipe_revision_id AS saved_recipe_revision_id
    FROM unit u
    JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
    LEFT JOIN effective_spec s ON s.id = coalesce(u.applied_spec_id, u.desired_spec_id)
    LEFT JOIN effective_spec d ON d.id = u.desired_spec_id AND d.id IS NOT s.id
    WHERE u.id = ${unitId} AND u.deleted_at IS NULL
  `.pipe(Rows.oneOption(PassRow));
  if (Option.isNone(found)) return Option.none<Read>();
  const row = found.value;
  const settings = yield* StartSettings.read;
  const readiness = yield* checkedBy({
    readiness: row.readiness,
    recipeRevisionId: row.recipe_revision_id,
  });
  const saved =
    row.saves === 1
      ? yield* checkedBy({
          readiness: row.saved_readiness,
          recipeRevisionId: row.saved_recipe_revision_id,
        })
      : readiness;
  const open = yield* sql`
    SELECT id, container_id, generation, started_at, engine_started_at, ready_at, ready_by,
      ready_probe_json, first_seq
    FROM run
    WHERE unit_id = ${unitId} AND exited_at IS NULL
    ORDER BY generation DESC LIMIT 1
  `.pipe(Rows.oneOption(OpenRunRow));
  const last = yield* sql`
    SELECT exited_at, cause FROM run WHERE unit_id = ${unitId} AND exited_at IS NOT NULL
    ORDER BY generation DESC LIMIT 1
  `.pipe(Rows.oneOption(ClosedRunRow));
  const intent = yield* sql`
    SELECT container_id, reason, recorded_at FROM stop_intent WHERE unit_id = ${unitId} AND ended_at IS NULL
    ORDER BY recorded_at DESC LIMIT 1
  `.pipe(Rows.oneOption(IntentRow));
  const holder = yield* Holds.holderOf(unitId);
  // Only compute the config fingerprint on crash restarts to avoid extra DB reads on normal passes.
  const crashed =
    Option.isNone(open) &&
    Option.exists(last, (run) => run.cause === "crash" || run.cause === "after OOM");
  return Option.some<Read>({
    rows: {
      unitId,
      wanted: row.wanted_state,
      state: row.observed_state ?? "new",
      cause: row.observed_cause,
      openRun: Option.match(open, {
        onNone: () => null,
        onSome: (run) => ({
          runId: run.id,
          containerId: run.container_id,
          generation: run.generation,
          engineStartedAt: BigInt(run.engine_started_at),
          startedAt: run.started_at,
          readyAt: run.ready_at,
          probe:
            run.ready_probe_json === null
              ? null
              : { ok: run.ready_probe_json.ok, detail: run.ready_probe_json.detail },
          readyBy: run.ready_by,
        }),
      }),
      lastRun: Option.getOrNull(
        Option.map(last, (run) => ({ exitedAt: run.exited_at, cause: run.cause })),
      ),
      generation: row.generation,
      intent: Option.getOrNull(
        Option.map(intent, (found) => ({
          containerId: found.container_id,
          reason: found.reason,
          at: found.recorded_at,
        })),
      ),
      held: heldForPass(holder, row.incomplete === 1, row.wanted_state),
      readiness: pacingOf(readiness, settings),
      savedReadiness: pacingOf(saved, settings),
      blockers: yield* blockersOf(unitId, startOf, now),
      dependencyWaitMs: 1000 * settings.readyTimeoutSeconds,
      configPending: yield* configPending(unitId, row.applied_config, crashed),
    },
    appliedContainerId: row.applied_container_id,
    unconfirmed: row.observed_unconfirmed === 1,
    readiness,
    bridgeIp: row.bridge_ip,
    firstSeq: Option.getOrNull(Option.flatMapNullishOr(open, (run) => run.first_seq)),
  });
});

export interface RunSpan {
  readonly firstSeq: number;
  /** `null` while console attach is still streaming this run. */
  readonly lastSeq: number | null;
}

export interface Opening {
  readonly runId: Ids.RunId;
  readonly unitId: Ids.UnitId;
  readonly containerId: string;
  readonly generation: number;
  readonly engineStartedAt: bigint;
  readonly span: RunSpan | null;
  /** The run is ready as it opens: its readiness asks only that it runs. */
  readonly ready: boolean;
  /** When its readiness wait runs out, in epoch milliseconds; `null` for a ready one. */
  readonly readyBy: number | null;
}

const millisOf = (nanos: bigint) => Number(nanos / 1_000_000n);

const endStopIntents = (unitId: Ids.UnitId, at: number) =>
  WriteSql.use((sql) =>
    sql`UPDATE stop_intent SET ended_at = ${at} WHERE unit_id = ${unitId} AND ended_at IS NULL`.pipe(
      Effect.asVoid,
    ),
  );

/**
 * Opens a run row keyed by `(container, StartedAt)`. Idempotent if a row for the same start is
 * already open. The run before it is closed by then: see `requireEndRead`.
 */
export const openRun = Effect.fn("ReconcileRows.openRun")(function* (run: Opening, at: number) {
  const sql = yield* WriteSql;
  const started = run.engineStartedAt.toString();
  yield* sql`
    INSERT INTO run
      (id, unit_id, container_id, generation, started_at, engine_started_at, exited_at,
        exit_code, oom_killed, cause, first_seq, last_seq, ready_at, ready_by)
    VALUES (${run.runId}, ${run.unitId}, ${run.containerId}, ${run.generation},
      ${millisOf(run.engineStartedAt)}, ${started}, NULL, NULL, 0, NULL,
      ${run.span?.firstSeq ?? null}, ${run.span?.lastSeq ?? null}, ${run.ready ? at : null},
      ${run.ready ? null : run.readyBy})
    ON CONFLICT (container_id, engine_started_at) DO NOTHING
  `;
  // A stop asked for before this run, whose pass never came, is not for it.
  yield* endStopIntents(run.unitId, at);
});

const unitChanged = (unitId: Ids.UnitId, at: number) =>
  resourceChanged({
    scope: Access.unitScope(unitId),
    resourceId: unitId,
    revision: null,
    kind: "unit",
    now: at,
  });

/**
 * Keeps what the open run's readiness check answered, and counts the run ready on a yes. Nothing
 * is written, and nobody told, when the run has ended or is ready already.
 */
export const recordReadiness = Effect.fn("ReconcileRows.recordReadiness")(function* (
  unitId: Ids.UnitId,
  runId: Ids.RunId,
  seen: { readonly ready: boolean; readonly probe: Decisions.ProbeAnswer | null },
  at: number,
) {
  const sql = yield* WriteSql;
  const probe =
    seen.probe === null ? null : yield* Effect.orDie(encodeProbe({ at, ...seen.probe }));
  const written = yield* sql`
    UPDATE run SET ready_at = ${seen.ready ? at : null},
      ready_probe_json = coalesce(${probe}, ready_probe_json)
    WHERE id = ${runId} AND unit_id = ${unitId} AND exited_at IS NULL AND ready_at IS NULL
    RETURNING id
  `;
  if (written.length === 0) return [];
  // A run now ready may be the last a unit that started without it was missing.
  const settled = seen.ready ? yield* Alerts.settleWaits(at) : [];
  return [unitChanged(unitId, at), ...settled];
});

/** Moves the open run's readiness deadline, for as long as it is not ready. */
export const extendReadiness = Effect.fn("ReconcileRows.extendReadiness")(function* (
  unitId: Ids.UnitId,
  byMs: number,
) {
  const sql = yield* WriteSql;
  yield* sql`
    UPDATE run SET ready_by = ready_by + ${byMs}
    WHERE unit_id = ${unitId} AND exited_at IS NULL AND ready_at IS NULL
  `;
  return [];
});

/**
 * Every start asks this before it replaces or starts a container that does not run: either one
 * drops the ended task, and with it how the run ended.
 */
export const requireEndRead = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    Effect.flatMap(
      sql`SELECT 1 FROM run WHERE unit_id = ${unitId} AND exited_at IS NULL`.values,
      (rows) => (rows.length === 0 ? Effect.void : Effect.fail(RunEndUnread.make({ unitId }))),
    ),
  );

/** Whether `runId` is still the unfinished run of `containerId`. */
export const isOpenRun = (runId: Ids.RunId, containerId: string | null) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql`
        SELECT 1 FROM run
        WHERE id = ${runId} AND container_id = ${containerId} AND exited_at IS NULL
      `.values,
      (rows) => rows.length > 0,
    ),
  );

const closeRun = (close: Decisions.Closing, span: RunSpan | null) =>
  WriteSql.use((sql) =>
    sql`
      UPDATE run SET exited_at = ${close.exitedAt}, exit_code = ${close.exitCode},
        oom_killed = ${close.oomKilled ? 1 : 0}, cause = ${close.cause},
        first_seq = coalesce(first_seq, ${span?.firstSeq ?? null}),
        last_seq = CASE WHEN ${span?.lastSeq ?? null} IS NULL THEN last_seq
          ELSE max(coalesce(last_seq, 0), ${span?.lastSeq ?? null}) END
      WHERE id = ${close.runId} AND exited_at IS NULL
    `.pipe(Effect.asVoid),
  );

/**
 * Updates console line bounds on an existing run row; unrecorded runs pick them up when opened. A
 * run that learns where its saved logs start says so: its list showed it without any.
 */
export const placeRunLines = Effect.fn("ReconcileRows.placeRunLines")(function* (lines: {
  readonly unitId: Ids.UnitId;
  readonly containerId: string;
  readonly generation: number;
  readonly span: RunSpan;
}) {
  const sql = yield* WriteSql;
  const run = sql`unit_id = ${lines.unitId} AND container_id = ${lines.containerId}
    AND generation = ${lines.generation}`;
  const unplaced = yield* sql`SELECT 1 FROM run WHERE ${run} AND first_seq IS NULL`;
  yield* sql`
    UPDATE run SET
      first_seq = coalesce(first_seq, ${lines.span.firstSeq}),
      last_seq = CASE WHEN ${lines.span.lastSeq} IS NULL THEN last_seq
        ELSE max(coalesce(last_seq, 0), ${lines.span.lastSeq}) END
    WHERE ${run}
  `;
  const now = yield* Clock.currentTimeMillis;
  const events = unplaced.length === 0 ? [] : [unitChanged(lines.unitId, now)];
  return { result: undefined, events };
});

export const recordStopIntent = (
  unitId: Ids.UnitId,
  intent: { readonly containerId: string; readonly reason: string; readonly at: number },
) =>
  WriteSql.use((sql) =>
    sql`
      INSERT INTO stop_intent (unit_id, container_id, reason, recorded_at)
      VALUES (${unitId}, ${intent.containerId}, ${intent.reason}, ${intent.at})
    `.pipe(Effect.asVoid),
  );

/**
 * Marks previously running units as unconfirmed on boot so readers see `unknown` instead of stale
 * pre-restart running state until the engine is inspected.
 */
export const unconfirmRunning = WriteSql.use((sql) =>
  sql`UPDATE unit SET observed_unconfirmed = 1 WHERE observed_state = 'running'`.pipe(
    Effect.asVoid,
  ),
);

export interface ObservedState {
  readonly unitId: Ids.UnitId;
  readonly state: Events.UnitState;
  readonly cause: string | null;
  readonly at: number;
  readonly runId?: Ids.RunId | null | undefined;
}

const stateEvent = (observed: ObservedState): Events.EventDraft => ({
  type: "unit.state",
  at: DateTime.makeUnsafe(observed.at),
  scope: Access.unitScope(observed.unitId),
  resourceId: observed.unitId,
  revision: null,
  data: { state: observed.state, cause: observed.cause },
});

export const writeState = Effect.fn("ReconcileRows.writeState")(function* (
  observed: ObservedState,
) {
  const sql = yield* WriteSql;
  yield* sql`
    UPDATE unit SET observed_state = ${observed.state}, observed_cause = ${observed.cause},
      observed_at = ${observed.at}, observed_unconfirmed = 0,
      observed_run_id = ${observed.runId === undefined ? sql`observed_run_id` : observed.runId}
    WHERE id = ${observed.unitId}
  `;
  return stateEvent(observed);
});

const CurrentState = Schema.Struct({
  observed_state: Schema.NullOr(Events.UnitState),
  observed_cause: Schema.NullOr(Schema.String),
});

/** Persists state and publishes `unit.state` only when the state or cause actually changed. */
export const changeState = Effect.fn("ReconcileRows.changeState")(function* (
  observed: ObservedState,
) {
  const current = yield* ReadSql.use(
    (sql) => sql`SELECT observed_state, observed_cause FROM unit WHERE id = ${observed.unitId}`,
  ).pipe(Rows.oneOption(CurrentState));
  const same = Option.exists(
    current,
    (row) => row.observed_state === observed.state && row.observed_cause === observed.cause,
  );
  return same ? [] : [yield* writeState(observed)];
});

export const setWanted = (unitId: Ids.UnitId, wanted: "running" | "stopped", at: number) =>
  WriteSql.use((sql) =>
    sql`UPDATE unit SET wanted_state = ${wanted}, updated_at = ${at} WHERE id = ${unitId}`.pipe(
      Effect.asVoid,
    ),
  );

const encodeDetail = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
    ),
  ),
);

export const appendHistory = Effect.fn("ReconcileRows.appendHistory")(function* (entry: {
  readonly unitId: Ids.UnitId;
  readonly actor: string;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
  readonly at: number;
  readonly operationId?: Ids.OperationId | null | undefined;
}) {
  const sql = yield* WriteSql;
  const id = yield* Ids.make("aud");
  const detail = yield* Effect.orDie(encodeDetail(entry.detail));
  yield* sql`
    INSERT INTO history_entry
      (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json, operation_id)
    SELECT ${id}, ${entry.at}, p.organisation_id, u.project_id, u.id, ${entry.actor},
      ${entry.verb}, ${detail}, ${entry.operationId ?? null}
    FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${entry.unitId}
  `;
  return {
    type: "history.appended",
    at: DateTime.makeUnsafe(entry.at),
    scope: Access.unitScope(entry.unitId),
    resourceId: id,
    revision: null,
    data: { entryId: id },
  } satisfies Events.EventDraft;
});

export const lockedByOther = (unitId: Ids.UnitId, operationId: Ids.OperationId | null) =>
  Effect.map(Holds.holderOf(unitId), (holder) => holder !== null && holder !== operationId);

const LockHolderRow = Schema.Struct({ id: Ids.OperationId });

export const volumesLockedByOther = (
  volumes: ReadonlyArray<Ids.VolumeId>,
  operationId: Ids.OperationId | null,
) =>
  volumes.length === 0
    ? Effect.succeed<ReadonlyArray<Ids.OperationId>>([])
    : ReadSql.use((sql) =>
        sql`
        SELECT DISTINCT operation_id AS id FROM operation_lock
        WHERE ${sql.in("resource_key", Arr.map(volumes, Locks.volumeLock))}
        ORDER BY operation_id
      `.pipe(
          Rows.all(LockHolderRow),
          Effect.map((rows) =>
            Arr.filterMap(rows, (row) =>
              row.id === operationId ? Result.failVoid : Result.succeed(row.id),
            ),
          ),
        ),
      );

const forgetApplied = (unitId: Ids.UnitId) =>
  WriteSql.use((sql) =>
    sql`
      UPDATE unit SET applied_container_id = NULL, applied_spec_id = NULL,
        applied_config = NULL, applied_limits_json = NULL
      WHERE id = ${unitId}
    `.pipe(Effect.asVoid),
  );

const takeContainer = (unitId: Ids.UnitId, containerId: string) =>
  WriteSql.use((sql) =>
    sql`
      UPDATE unit SET applied_container_id = ${containerId}, applied_spec_id = NULL,
        applied_config = NULL, applied_limits_json = NULL
      WHERE id = ${unitId} AND coalesce(applied_container_id, '') <> ${containerId}
    `.pipe(Effect.asVoid),
  );

const SYSTEM = "system";

export interface Recording {
  readonly read: Read;
  readonly plan: Decisions.Plan;
  /** Container currently holding the unit's name, or `null` if none. */
  readonly holder: string | null;
  readonly at: number;
  readonly runId: Ids.RunId;
  readonly spanOf: (run: {
    readonly containerId: string;
    readonly generation: number;
  }) => RunSpan | null;
}

interface Note {
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
}

const notesOf = ({ plan, read }: Recording) =>
  Arr.flatten<ReadonlyArray<ReadonlyArray<Note>>>([
    plan.close?.cause === "unknown"
      ? [
          {
            verb: "unit.exited.unknown",
            detail: {
              runId: plan.close.runId,
              rule: plan.close.rule,
              ...(plan.close.exitCode === null ? {} : { exitCode: plan.close.exitCode }),
            },
          },
        ]
      : [],
    plan.state?.state === "halted" && read.rows.state !== "halted"
      ? [{ verb: "unit.halted", detail: { crashes: plan.memory.restart.crashes.length } }]
      : [],
    plan.waitedOutFor.length > 0
      ? [{ verb: "unit.start.waitTimedOut", detail: { dependencies: plan.waitedOutFor.length } }]
      : [],
    plan.readyLate
      ? [{ verb: "unit.ready.timedOut", detail: { waitedMs: read.rows.readiness.timeoutMs } }]
      : [],
    plan.drift && plan.action._tag === "stop"
      ? [{ verb: "unit.stopped.drift", detail: { containerId: plan.action.containerId } }]
      : [],
  ]);

/** Whether the run is late for the first time: a node that restarted finds the same run late again. */
const firstLate = ({ plan, read, at }: Recording) =>
  !plan.readyLate || read.rows.openRun === null
    ? Effect.succeed(false)
    : WriteSql.use((sql) =>
        Effect.map(
          sql`
            UPDATE run SET ready_late_at = ${at}
            WHERE id = ${read.rows.openRun?.runId ?? null} AND ready_late_at IS NULL RETURNING id
          `,
          (rows) => rows.length > 0,
        ),
      );

export const record = Effect.fn("ReconcileRows.record")(function* (found: Recording) {
  const readyLate = yield* firstLate(found);
  const recording: Recording = { ...found, plan: { ...found.plan, readyLate } };
  const { read: before, plan, at } = recording;
  const unitId = before.rows.unitId;
  if (plan.close !== null) {
    const generation = before.rows.openRun?.generation ?? 0;
    const span = recording.spanOf({ containerId: plan.close.containerId, generation });
    yield* closeRun(plan.close, span);
  }
  if (recording.holder === null && before.appliedContainerId !== null) {
    yield* forgetApplied(unitId);
  } else if (recording.holder !== null && plan.adopt === null) {
    yield* takeContainer(unitId, recording.holder);
  }
  if (plan.adopt !== null) {
    yield* takeContainer(unitId, plan.adopt.containerId);
    yield* openRun(
      {
        runId: recording.runId,
        unitId,
        containerId: plan.adopt.containerId,
        generation: plan.adopt.generation,
        engineStartedAt: plan.adopt.engineStartedAt,
        span: recording.spanOf(plan.adopt),
        ready: plan.adopt.ready,
        readyBy: plan.adopt.readyBy,
      },
      at,
    );
  }
  const events: Array<Events.EventDraft> = [];
  if (plan.state !== null) {
    const runId = plan.adopt !== null ? recording.runId : plan.close !== null ? null : undefined;
    const state = yield* writeState({ unitId, ...plan.state, at, runId });
    events.push(state);
  } else if (before.unconfirmed) {
    yield* WriteSql.use(
      (sql) => sql`UPDATE unit SET observed_unconfirmed = 0 WHERE id = ${unitId}`,
    );
    // Readers showed it unknown since boot: confirmed, it reads as its state again.
    events.push(stateEvent({ unitId, state: before.rows.state, cause: before.rows.cause, at }));
  }
  if (plan.closeIntent) yield* endStopIntents(unitId, at);
  const open = before.rows.openRun;
  if (plan.action._tag === "stop" && before.rows.intent === null && open !== null) {
    const { containerId } = plan.action;
    yield* recordStopIntent(unitId, { containerId, reason: ENDED_CAUSE["planned stop"], at });
  }
  if (open !== null && plan.close === null && (plan.ready || plan.probe !== null)) {
    events.push(...(yield* recordReadiness(unitId, open.runId, plan, at)));
  }
  for (const note of notesOf(recording)) {
    const history = yield* appendHistory({ unitId, actor: SYSTEM, ...note, at });
    events.push(history);
  }
  events.push(...(yield* alertsOf(recording)));
  return events;
});

const NameRow = Schema.Struct({ name: Schema.String });

const nameOf = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`SELECT name FROM unit WHERE id = ${unitId}`.pipe(
      Rows.oneOption(NameRow),
      Effect.map((row) =>
        Option.match(row, { onNone: () => unitId, onSome: (found) => found.name }),
      ),
    ),
  );

/** `dependency_ready_timeout`, `ready_timeout` and `crash_loop_halted`, about the unit itself, on its own scope. */
const alertsOf = Effect.fn("ReconcileRows.alertsOf")(function* ({ plan, read, at }: Recording) {
  const unitId = read.rows.unitId;
  const scope = Access.unitScope(unitId);
  const about = yield* nameOf(unitId);
  const events: Array<Events.EventDraft> = [];
  if (plan.waitedOutFor.length > 0) {
    // The late units may be another scope's: the alert counts them, its readers see their names.
    const late = plan.waitedOutFor.length;
    const raised = yield* Alerts.raise({
      kind: "dependency_ready_timeout",
      severity: "warning",
      scope,
      subject: scope,
      summary: Alerts.waitedOutSummary(about, [], late),
      detail: { unit: about, dependencies: late },
      related: plan.waitedOutFor,
      at,
    });
    events.push(raised);
  }
  // Whatever this pass changed may be what an earlier alert's unit was still held back by.
  events.push(...(yield* Alerts.settleWaits(at)));
  if (plan.readyLate) {
    const raised = yield* Alerts.raise({
      kind: "ready_timeout",
      severity: "warning",
      scope,
      subject: scope,
      summary: `${about} runs, but is not ready after its readiness timeout.`,
      detail: { unit: about, probe: read.rows.openRun?.probe?.detail ?? null },
      at,
    });
    events.push(raised);
  }
  if (plan.state?.state === "halted" && read.rows.state !== "halted") {
    const raised = yield* Alerts.raise({
      kind: "crash_loop_halted",
      severity: "critical",
      scope,
      subject: scope,
      summary: `${about} keeps crashing: alloco stopped restarting it.`,
      detail: { unit: about, crashes: plan.memory.restart.crashes.length },
      at,
    });
    events.push(raised);
  }
  return events;
});

/** A run that has lasted ends the alert its unit's crash loop raised. */
export const resolveHalt = (unitId: Ids.UnitId, at: number) =>
  Alerts.resolve("crash_loop_halted", Access.unitScope(unitId), at);

export const haltAlerted = (unitId: Ids.UnitId) =>
  Alerts.isOpen(["crash_loop_halted"], Access.unitScope(unitId));

const ViewRow = Schema.Struct({
  id: Ids.UnitId,
  wanted_state: Catalog.WantedState,
  observed_state: Schema.NullOr(Events.UnitState),
  observed_cause: Schema.NullOr(Schema.String),
  observed_at: Schema.NullOr(Schema.Int),
  applied_container_id: Schema.NullOr(Schema.String),
  run_id: Schema.NullOr(Ids.RunId),
  run_container_id: Schema.NullOr(Schema.String),
  run_generation: Schema.NullOr(Schema.Int),
  run_engine_started_at: Schema.NullOr(Schema.String),
  run_ready_at: Schema.NullOr(Schema.Int),
});
export type ViewRow = typeof ViewRow.Type;

export const viewRows = (unitId?: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT u.id, u.wanted_state, u.observed_state, u.observed_cause, u.observed_at,
        u.applied_container_id, r.id AS run_id, r.container_id AS run_container_id,
        r.generation AS run_generation, r.engine_started_at AS run_engine_started_at,
        r.ready_at AS run_ready_at
      FROM unit u
      JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
      LEFT JOIN run r ON r.id = (
        SELECT id FROM run WHERE unit_id = u.id AND exited_at IS NULL
        ORDER BY generation DESC LIMIT 1
      )
      WHERE u.deleted_at IS NULL ${unitId === undefined ? sql`` : sql`AND u.id = ${unitId}`}
      ORDER BY u.id
    `.pipe(Rows.all(ViewRow)),
  );
