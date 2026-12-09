/**
 * SQLite reads and transactional commits for reconciler passes (runs, stop intents, observed state,
 * and history).
 */
import { Access, Catalog, Events, Ids } from "@alloco/contract";
import type { HistoryVerbs } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as UnitConfig from "#catalog/UnitConfig.ts";
import * as Holds from "#ops/Holds.ts";
import * as Locks from "#ops/Locks.ts";
import * as Rows from "#store/Rows.ts";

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
  SqlClient.SqlClient.use((sql) =>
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
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT c.host_port, c.protocol FROM port_claim c JOIN unit_port p ON p.id = c.port_id
      WHERE p.unit_id = ${unitId} ORDER BY c.host_port, c.protocol
    `.pipe(Rows.all(PublishedRow)),
  );

const PassRow = Schema.Struct({
  wanted_state: Catalog.WantedState,
  observed_state: Schema.NullOr(Events.UnitState),
  observed_cause: Schema.NullOr(Schema.String),
  observed_unconfirmed: Schema.Int,
  applied_container_id: Schema.NullOr(Schema.String),
  applied_config: Schema.NullOr(Schema.String),
  generation: Schema.Int,
  waiting_on: Schema.Int,
});

const OpenRunRow = Schema.Struct({
  id: Ids.RunId,
  container_id: Schema.String,
  generation: Schema.Int,
  started_at: Schema.Int,
  /** Docker `StartedAt` in nanoseconds as decimal text (exceeds JS safe integer precision). */
  engine_started_at: Schema.String,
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

const IntentRow = Schema.Struct({ container_id: Schema.String, reason: Schema.String });

export interface Read {
  readonly rows: Decisions.Rows;
  readonly appliedContainerId: string | null;
  /** True when SQLite reported the unit running at boot and no pass has inspected Docker yet. */
  readonly unconfirmed: boolean;
}

const waitingOn = (sql: SqlClient.SqlClient) => sql`
  SELECT count(*) FROM unit_dependency d
  JOIN unit a ON a.id = d.starts_after_unit_id AND a.deleted_at IS NULL
  JOIN project ap ON ap.id = a.project_id AND ap.deleted_at IS NULL
  WHERE d.unit_id = u.id AND coalesce(a.observed_state, 'new') <> 'running' AND (
    ap.organisation_id = p.organisation_id OR EXISTS (
      SELECT 1 FROM share s
      WHERE s.revoked_at IS NULL AND s.receiving_organisation_id = p.organisation_id
        AND s.scope = 'unit:' || a.id
    )
  )
`;

const configPending = (unitId: Ids.UnitId, applied: string | null, wanted: boolean) =>
  wanted
    ? Effect.map(UnitConfig.fingerprint(unitId), (now) => UnitConfig.behind(applied, now))
    : Effect.succeed(false);

export const waiting = (unitId: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.map(
      sql`SELECT 1 FROM unit WHERE id = ${unitId} AND observed_state = 'waiting'`.values,
      (rows) => rows.length > 0,
    ),
  );

export const stoppedAs = (unitId: Ids.UnitId, wanted: "running" | "stopped" | null) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.map(
      sql`
        SELECT 1 FROM unit
        WHERE id = ${unitId} AND coalesce(observed_state, 'new') IN ('stopped', 'new')
          AND (${wanted} IS NULL OR wanted_state = ${wanted})
      `.values,
      (rows) => rows.length > 0,
    ),
  );

export const read = Effect.fn("ReconcileRows.read")(function* (unitId: Ids.UnitId) {
  const sql = yield* SqlClient.SqlClient;
  const found = yield* sql`
    SELECT u.wanted_state, u.observed_state, u.observed_cause, u.observed_unconfirmed,
      u.applied_container_id, u.applied_config,
      coalesce((SELECT max(generation) FROM run r WHERE r.unit_id = u.id), 0) AS generation,
      (${waitingOn(sql)}) AS waiting_on
    FROM unit u
    JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
    WHERE u.id = ${unitId} AND u.deleted_at IS NULL
  `.pipe(Rows.oneOption(PassRow));
  if (Option.isNone(found)) return Option.none<Read>();
  const row = found.value;
  const open = yield* sql`
    SELECT id, container_id, generation, started_at, engine_started_at FROM run
    WHERE unit_id = ${unitId} AND exited_at IS NULL
    ORDER BY generation DESC LIMIT 1
  `.pipe(Rows.oneOption(OpenRunRow));
  const last = yield* sql`
    SELECT exited_at, cause FROM run WHERE unit_id = ${unitId} AND exited_at IS NOT NULL
    ORDER BY generation DESC LIMIT 1
  `.pipe(Rows.oneOption(ClosedRunRow));
  const intent = yield* sql`
    SELECT container_id, reason FROM stop_intent WHERE unit_id = ${unitId} AND ended_at IS NULL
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
        })),
      ),
      held: holder !== null,
      dependenciesRunning: row.waiting_on === 0,
      configPending: yield* configPending(unitId, row.applied_config, crashed),
    },
    appliedContainerId: row.applied_container_id,
    unconfirmed: row.observed_unconfirmed === 1,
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
}

const millisOf = (nanos: bigint) => Number(nanos / 1_000_000n);

/**
 * Opens a run row keyed by `(container, StartedAt)`, closing any other open run as unseen.
 * Idempotent if a row for the same start is already open.
 */
export const openRun = Effect.fn("ReconcileRows.openRun")(function* (run: Opening, at: number) {
  const sql = yield* SqlClient.SqlClient;
  const started = run.engineStartedAt.toString();
  yield* sql`
    UPDATE run SET exited_at = max(started_at, ${at}), cause = 'unknown'
    WHERE unit_id = ${run.unitId} AND exited_at IS NULL
      AND NOT (container_id = ${run.containerId} AND engine_started_at = ${started})
  `;
  yield* sql`
    INSERT INTO run
      (id, unit_id, container_id, generation, started_at, engine_started_at, exited_at,
        exit_code, oom_killed, cause, first_seq, last_seq)
    VALUES (${run.runId}, ${run.unitId}, ${run.containerId}, ${run.generation},
      ${millisOf(run.engineStartedAt)}, ${started}, NULL, NULL, 0, NULL,
      ${run.span?.firstSeq ?? null}, ${run.span?.lastSeq ?? null})
    ON CONFLICT (container_id, engine_started_at) DO NOTHING
  `;
});

const closeRun = (close: Decisions.Closing, span: RunSpan | null) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      UPDATE run SET exited_at = ${close.exitedAt}, exit_code = ${close.exitCode},
        oom_killed = ${close.cause === "after OOM" ? 1 : 0}, cause = ${close.cause},
        first_seq = coalesce(first_seq, ${span?.firstSeq ?? null}),
        last_seq = CASE WHEN ${span?.lastSeq ?? null} IS NULL THEN last_seq
          ELSE max(coalesce(last_seq, 0), ${span?.lastSeq ?? null}) END
      WHERE id = ${close.runId} AND exited_at IS NULL
    `.pipe(Effect.asVoid),
  );

/** Updates console line bounds on an existing run row; unrecorded runs pick them up when opened. */
export const placeRunLines = (lines: {
  readonly unitId: string;
  readonly containerId: string;
  readonly generation: number;
  readonly span: RunSpan;
}) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      UPDATE run SET
        first_seq = coalesce(first_seq, ${lines.span.firstSeq}),
        last_seq = CASE WHEN ${lines.span.lastSeq} IS NULL THEN last_seq
          ELSE max(coalesce(last_seq, 0), ${lines.span.lastSeq}) END
      WHERE unit_id = ${lines.unitId} AND container_id = ${lines.containerId}
        AND generation = ${lines.generation}
    `.pipe(Effect.asVoid),
  );

export const recordStopIntent = (
  unitId: Ids.UnitId,
  intent: { readonly containerId: string; readonly reason: string; readonly at: number },
) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      INSERT INTO stop_intent (unit_id, container_id, reason, recorded_at)
      VALUES (${unitId}, ${intent.containerId}, ${intent.reason}, ${intent.at})
    `.pipe(Effect.asVoid),
  );

const endStopIntents = (unitId: Ids.UnitId, at: number) =>
  SqlClient.SqlClient.use((sql) =>
    sql`UPDATE stop_intent SET ended_at = ${at} WHERE unit_id = ${unitId} AND ended_at IS NULL`.pipe(
      Effect.asVoid,
    ),
  );

/**
 * Marks previously running units as unconfirmed on boot so readers see `unknown` instead of stale
 * pre-restart running state until Docker is inspected.
 */
export const unconfirmRunning = SqlClient.SqlClient.use((sql) =>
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

export const writeState = Effect.fn("ReconcileRows.writeState")(function* (
  observed: ObservedState,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE unit SET observed_state = ${observed.state}, observed_cause = ${observed.cause},
      observed_at = ${observed.at}, observed_unconfirmed = 0,
      observed_run_id = ${observed.runId === undefined ? sql`observed_run_id` : observed.runId}
    WHERE id = ${observed.unitId}
  `;
  const event: Events.EventDraft = {
    type: "unit.state",
    at: DateTime.makeUnsafe(observed.at),
    scope: Access.unitScope(observed.unitId),
    resourceId: observed.unitId,
    revision: null,
    data: { state: observed.state, cause: observed.cause },
  };
  return event;
});

const CurrentState = Schema.Struct({
  observed_state: Schema.NullOr(Events.UnitState),
  observed_cause: Schema.NullOr(Schema.String),
});

/** Persists state and publishes `unit.state` only when the state or cause actually changed. */
export const changeState = Effect.fn("ReconcileRows.changeState")(function* (
  observed: ObservedState,
) {
  const current = yield* SqlClient.SqlClient.use(
    (sql) => sql`SELECT observed_state, observed_cause FROM unit WHERE id = ${observed.unitId}`,
  ).pipe(Rows.oneOption(CurrentState));
  const same = Option.exists(
    current,
    (row) => row.observed_state === observed.state && row.observed_cause === observed.cause,
  );
  return same ? [] : [yield* writeState(observed)];
});

export const setWanted = (unitId: Ids.UnitId, wanted: "running" | "stopped", at: number) =>
  SqlClient.SqlClient.use((sql) =>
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
  const sql = yield* SqlClient.SqlClient;
  const id = yield* Ids.make("aud");
  const detail = yield* Effect.orDie(encodeDetail(entry.detail));
  yield* sql`
    INSERT INTO history_entry
      (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json, operation_id)
    SELECT ${id}, ${entry.at}, p.organisation_id, u.project_id, u.id, ${entry.actor},
      ${entry.verb}, ${detail}, ${entry.operationId ?? null}
    FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${entry.unitId}
  `;
  const appended: Events.EventDraft = {
    type: "history.appended",
    at: DateTime.makeUnsafe(entry.at),
    scope: Access.unitScope(entry.unitId),
    resourceId: id,
    revision: null,
    data: { entryId: id },
  };
  return appended;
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
    : SqlClient.SqlClient.use((sql) =>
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
  SqlClient.SqlClient.use((sql) =>
    sql`
      UPDATE unit SET applied_container_id = NULL, applied_spec_id = NULL,
        applied_config = NULL, applied_limits_json = NULL
      WHERE id = ${unitId}
    `.pipe(Effect.asVoid),
  );

const takeContainer = (unitId: Ids.UnitId, containerId: string) =>
  SqlClient.SqlClient.use((sql) =>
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
      ? [{ verb: "unit.halted", detail: { crashes: plan.memory.crashes.length } }]
      : [],
    plan.row === "restartedOutside" ? [{ verb: "unit.restarted.outside", detail: {} }] : [],
    plan.waitedOut
      ? [{ verb: "unit.start.waitTimedOut", detail: { waitedMs: Decisions.DEPENDENCY_WAIT_MS } }]
      : [],
    plan.row === "stoppedOutside" ? [{ verb: "unit.stopped.outside", detail: {} }] : [],
    plan.drift && plan.action._tag === "stop"
      ? [{ verb: "unit.stopped.drift", detail: { containerId: plan.action.containerId } }]
      : [],
  ]);

export const record = Effect.fn("ReconcileRows.record")(function* (recording: Recording) {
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
    yield* SqlClient.SqlClient.use(
      (sql) => sql`UPDATE unit SET observed_unconfirmed = 0 WHERE id = ${unitId}`,
    );
  }
  if (plan.wanted !== null) yield* setWanted(unitId, plan.wanted, at);
  if (plan.closeIntent) yield* endStopIntents(unitId, at);
  for (const note of notesOf(recording)) {
    const history = yield* appendHistory({ unitId, actor: SYSTEM, ...note, at });
    events.push(history);
  }
  return events;
});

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
});
export type ViewRow = typeof ViewRow.Type;

export const viewRows = (unitId?: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT u.id, u.wanted_state, u.observed_state, u.observed_cause, u.observed_at,
        u.applied_container_id, r.id AS run_id, r.container_id AS run_container_id,
        r.generation AS run_generation, r.engine_started_at AS run_engine_started_at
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
