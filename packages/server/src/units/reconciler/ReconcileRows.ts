/** What the reconciler reads from and commits to SQLite. */
import { Access, Catalog, Events, type HistoryVerbs, Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as UnitConfig from "#catalog/UnitConfig.ts";
import * as Alerts from "#ops/Alerts.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import { appendHistory, type Detail } from "#ops/HistoryEntries.ts";
import * as Holds from "#ops/Holds.ts";
import { checkedBy } from "#recipes/RecipeRevisions.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as StartSettings from "../StartSettings.ts";
import { ENDED_CAUSE } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";

export const SYSTEM = "system";

const UnitRow = Schema.Struct({
  unitId: Ids.UnitId,
  projectId: Ids.ProjectId,
  organisationId: Ids.OrgId,
  name: Schema.String,
  projectName: Schema.String,
  organisationName: Schema.String,
  bridgeIp: Schema.String,
  subnet: Schema.String,
  limits: Schema.fromJsonString(Catalog.UnitLimits),
  desiredSpecId: Schema.NullOr(Ids.SpecId),
  appliedSpecId: Schema.NullOr(Ids.SpecId),
  appliedContainerId: Schema.NullOr(Schema.String),
});
export type UnitRow = typeof UnitRow.Type;

export const readUnit = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT u.id AS "unitId", u.project_id AS "projectId", p.organisation_id AS "organisationId",
        u.name, p.name AS "projectName", o.name AS "organisationName", u.bridge_ip AS "bridgeIp",
        p.subnet, u.limits_json AS limits, u.desired_spec_id AS "desiredSpecId",
        u.applied_spec_id AS "appliedSpecId", u.applied_container_id AS "appliedContainerId"
      FROM unit u JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
        JOIN organisation o ON o.id = p.organisation_id
      WHERE u.id = ${unitId} AND u.deleted_at IS NULL
    `.pipe(Rows.oneOption(UnitRow)),
  );

const Answer = Schema.Struct({ ok: Schema.Boolean, detail: Schema.String });
const encodeProbe = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ at: Schema.Int, ...Answer.fields })),
);

const RunCause = Schema.Literals([
  "crash",
  "after OOM",
  "planned stop",
  "manual stop",
  "engine restart",
  "unknown",
]);

const OpenRun = Schema.Struct({
  runId: Ids.RunId,
  containerId: Schema.String,
  generation: Schema.Int,
  startedAt: Schema.Int,
  engineStartedAt: Schema.BigIntFromString,
  readyAt: Schema.NullOr(Schema.Int),
  readyBy: Schema.NullOr(Schema.Int),
  pausedAt: Schema.NullOr(Schema.Int),
  probe: Schema.NullOr(Answer),
  firstSeq: Schema.NullOr(Schema.Int),
});
const LastRun = Schema.Struct({ exitedAt: Schema.Int, cause: Schema.NullOr(RunCause) });
const Intent = Schema.Struct({
  containerId: Schema.String,
  reason: Schema.String,
  at: Schema.Int,
});

const PassRow = Schema.Struct({
  incomplete: Schema.Int,
  wanted: Catalog.WantedState,
  state: Schema.NullOr(Events.UnitState),
  cause: Schema.NullOr(Schema.String),
  unconfirmed: Schema.BooleanFromBit,
  appliedContainerId: Schema.NullOr(Schema.String),
  appliedConfig: Schema.NullOr(Schema.String),
  bridgeIp: Schema.String,
  generation: Schema.Int,
  readiness: Schema.NullOr(Schema.fromJsonString(Catalog.UnitReadiness)),
  recipeRevisionId: Schema.NullOr(Ids.RecipeRevisionId),
  savedReadiness: Schema.NullOr(Schema.fromJsonString(Catalog.UnitReadiness)),
  savedRecipeRevisionId: Schema.NullOr(Ids.RecipeRevisionId),
  openRun: Schema.NullOr(Schema.fromJsonString(OpenRun)),
  lastRun: Schema.NullOr(Schema.fromJsonString(LastRun)),
  intent: Schema.NullOr(Schema.fromJsonString(Intent)),
});

export interface Read {
  readonly rows: Decisions.Rows;
  readonly appliedContainerId: string | null;
  /** SQLite had it running at boot and no pass has looked at the engine since. */
  readonly unconfirmed: boolean;
  readonly readiness: Catalog.UnitReadiness;
  readonly savedReadiness: Catalog.UnitReadiness;
  readonly bridgeIp: string;
  /** The open run's first console line. */
  readonly firstSeq: number | null;
  readonly maxConcurrentStarts: number;
}

const IMAGE_CHECK_EVERY_MS = 5000;
const CONSOLE_EVERY_MS = 2000;

const pacingOf = (check: Catalog.UnitReadiness, defaultSeconds: number): Decisions.Readiness => {
  if (check.type === "running") {
    return { kind: "running", intervalMs: 0, timeoutMs: 1000 * defaultSeconds };
  }
  const timeoutMs = 1000 * (check.timeoutSeconds ?? defaultSeconds);
  if (check.type === "docker") {
    return { kind: "docker", intervalMs: IMAGE_CHECK_EVERY_MS, timeoutMs };
  }
  if (check.type === "console") {
    return { kind: "probe", intervalMs: CONSOLE_EVERY_MS, timeoutMs };
  }
  const everySeconds = check.intervalSeconds ?? Catalog.READINESS_DEFAULTS.intervalSeconds;
  return { kind: "probe", intervalMs: 1000 * everySeconds, timeoutMs };
};

const DependencyRow = Schema.Struct({
  unitId: Ids.UnitId,
  queued: Schema.BooleanFromBit,
  paused: Schema.BooleanFromBit,
  readyBy: Schema.NullOr(Schema.Int),
});

/**
 * The units `unitId` starts after that have no ready run, of its own organisation or shared with
 * it. `readyByOf` is the deadline this process remembers; else the open run's own counts. No clock
 * runs for one that alloco holds paused.
 */
const blockersOf = Effect.fn("ReconcileRows.blockersOf")(function* (
  unitId: Ids.UnitId,
  readyByOf: (unitId: Ids.UnitId) => number | null,
  now: Decisions.Now,
) {
  const sql = yield* ReadSql;
  const unready = yield* sql`
    SELECT a.id AS "unitId", a.wanted_state = 'running' AND a.observed_state IS 'waiting' AS queued,
      r.ready_by AS "readyBy", r.paused_at IS NOT NULL AS paused
    FROM unit_dependency d
    JOIN unit u ON u.id = d.unit_id
    JOIN project p ON p.id = u.project_id
    JOIN unit a ON a.id = d.starts_after_unit_id
    JOIN project ap ON ap.id = a.project_id AND ap.deleted_at IS NULL
    LEFT JOIN run r ON r.unit_id = a.id AND r.exited_at IS NULL
    WHERE d.unit_id = ${unitId} AND NOT (a.observed_state IS 'running' AND r.ready_at IS NOT NULL)
      AND (ap.organisation_id = p.organisation_id OR EXISTS (
        SELECT 1 FROM share s
        WHERE s.revoked_at IS NULL AND s.receiving_organisation_id = p.organisation_id
          AND s.scope = 'unit:' || a.id
      ))
    ORDER BY a.id
  `.pipe(Rows.all(DependencyRow));
  return Arr.map(unready, (dependency): Decisions.Blocker => {
    if (dependency.paused) return { _tag: "queued", unitId: dependency.unitId };
    const recorded = dependency.readyBy === null ? null : now.mono + dependency.readyBy - now.wall;
    const readyBy = readyByOf(dependency.unitId) ?? recorded;
    if (readyBy !== null) return { _tag: "starting", unitId: dependency.unitId, readyBy };
    return { _tag: dependency.queued ? "queued" : "idle", unitId: dependency.unitId };
  });
});

/** An operation holds the unit, or partly written files keep a wanted one from starting. */
const heldForPass = (
  holder: Ids.OperationId | null,
  incomplete: boolean,
  wanted: Decisions.Rows["wanted"],
) => holder !== null || (incomplete && wanted === "running");

export const read = Effect.fn("ReconcileRows.read")(function* (
  unitId: Ids.UnitId,
  readyByOf: (unitId: Ids.UnitId) => number | null,
  now: Decisions.Now,
) {
  const sql = yield* ReadSql;
  const found = yield* sql`
    SELECT u.wanted_state AS wanted, u.observed_state AS state, u.observed_cause AS cause,
      u.observed_unconfirmed AS unconfirmed, u.applied_container_id AS "appliedContainerId",
      u.applied_config AS "appliedConfig", u.bridge_ip AS "bridgeIp",
      EXISTS (SELECT 1 FROM mount m JOIN volume v ON v.id = m.volume_id
        WHERE m.unit_id = u.id AND v.interrupted_write IS NOT NULL) AS incomplete,
      coalesce((SELECT max(generation) FROM run WHERE unit_id = u.id), 0) AS generation,
      json_extract(s.spec_json, '$.readiness') AS readiness,
      s.recipe_revision_id AS "recipeRevisionId",
      json_extract(d.spec_json, '$.readiness') AS "savedReadiness",
      d.recipe_revision_id AS "savedRecipeRevisionId",
      (SELECT json_object('runId', id, 'containerId', container_id, 'generation', generation,
          'startedAt', started_at, 'engineStartedAt', engine_started_at, 'readyAt', ready_at,
          'readyBy', ready_by, 'pausedAt', paused_at, 'probe', json(ready_probe_json), 'firstSeq', first_seq)
        FROM run WHERE unit_id = u.id AND exited_at IS NULL
        ORDER BY generation DESC LIMIT 1) AS "openRun",
      (SELECT json_object('exitedAt', exited_at, 'cause', cause)
        FROM run WHERE unit_id = u.id AND exited_at IS NOT NULL
        ORDER BY generation DESC LIMIT 1) AS "lastRun",
      (SELECT json_object('containerId', container_id, 'reason', reason, 'at', recorded_at)
        FROM stop_intent WHERE unit_id = u.id AND ended_at IS NULL
        ORDER BY recorded_at DESC LIMIT 1) AS intent
    FROM unit u
    JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
    LEFT JOIN effective_spec s ON s.id = coalesce(u.applied_spec_id, u.desired_spec_id)
    LEFT JOIN effective_spec d ON d.id = u.desired_spec_id
    WHERE u.id = ${unitId} AND u.deleted_at IS NULL
  `.pipe(Rows.oneOption(PassRow));
  if (Option.isNone(found)) return Option.none<Read>();
  const row = found.value;
  const { maxConcurrentStarts, readyTimeoutSeconds } = yield* StartSettings.readRevised;
  const readiness = yield* checkedBy(row);
  const savedReadiness = yield* checkedBy({
    readiness: row.savedReadiness,
    recipeRevisionId: row.savedRecipeRevisionId,
  });
  const { openRun, lastRun, wanted } = row;
  const holder = yield* Holds.holderOf(unitId);
  // The fingerprint reads all the unit's configuration, so only a crash restart asks for it.
  const restarts = wanted === "running" && openRun === null && Decisions.isCrash(lastRun?.cause);
  const rows: Decisions.Rows = {
    unitId,
    wanted,
    state: row.state ?? "new",
    cause: row.cause,
    openRun,
    lastRun,
    generation: row.generation,
    intent: row.intent,
    held: heldForPass(holder, row.incomplete === 1, wanted),
    readiness: pacingOf(readiness, readyTimeoutSeconds),
    savedReadiness: pacingOf(savedReadiness, readyTimeoutSeconds),
    blockers: yield* blockersOf(unitId, readyByOf, now),
    dependencyWaitMs: 1000 * readyTimeoutSeconds,
    configPending: restarts && (yield* UnitConfig.behind(unitId, row.appliedConfig)),
  };
  const { appliedContainerId, unconfirmed, bridgeIp } = row;
  return Option.some<Read>({
    rows,
    appliedContainerId,
    unconfirmed,
    readiness,
    savedReadiness,
    bridgeIp,
    firstSeq: openRun?.firstSeq ?? null,
    maxConcurrentStarts,
  });
});

const isUnit = (unitId: Ids.UnitId, holds: string) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql`SELECT 1 FROM unit WHERE id = ${unitId} AND ${sql.literal(holds)}`.values,
      (rows) => rows.length > 0,
    ),
  );

export const isRunning = (unitId: Ids.UnitId) => isUnit(unitId, "observed_state = 'running'");
export const waiting = (unitId: Ids.UnitId) => isUnit(unitId, "observed_state = 'waiting'");

/** Whether a stop that leaves it `wanted` would change nothing. */
export const alreadyStopped = (unitId: Ids.UnitId, wanted: "running" | "stopped" | null) =>
  isUnit(
    unitId,
    `coalesce(observed_state, 'new') IN ('stopped', 'new')${
      wanted === null ? "" : ` AND wanted_state = '${wanted}'`
    }`,
  );

export interface RunSpan {
  readonly firstSeq: number;
  /** `null` while the console still streams the run. */
  readonly lastSeq: number | null;
}

const unitChanged = (unitId: Ids.UnitId, now: number) =>
  resourceChanged({
    scope: Access.unitScope(unitId),
    resourceId: unitId,
    revision: null,
    kind: "unit",
    now,
  });

export interface StateChange {
  readonly state: Events.UnitState;
  readonly cause: string | null;
}

/** Records the state, and tells of it if it changed. */
export const writeState = Effect.fn("ReconcileRows.writeState")(function* (
  unitId: Ids.UnitId,
  { state, cause }: StateChange,
  at: number,
) {
  const sql = yield* WriteSql;
  const written = yield* sql`
    UPDATE unit SET observed_state = ${state}, observed_cause = ${cause},
      observed_at = iif((observed_state, observed_cause) IS (${state}, ${cause}), observed_at, ${at}),
      observed_unconfirmed = 0, observed_run_id = (
        SELECT id FROM run WHERE unit_id = ${unitId} AND exited_at IS NULL
        ORDER BY generation DESC LIMIT 1
      )
    WHERE id = ${unitId} AND (observed_unconfirmed = 1
      OR (observed_state, observed_cause) IS NOT (${state}, ${cause}))
    RETURNING id
  `;
  if (written.length === 0) return [];
  const event: Events.EventDraft = {
    type: "unit.state",
    at: DateTime.makeUnsafe(at),
    scope: Access.unitScope(unitId),
    resourceId: unitId,
    revision: null,
    data: { state, cause },
  };
  return [event];
});

/** A unit that starts to count against its organisation's budget must fit it. */
const admitState = Effect.fn("ReconcileRows.admitState")(function* (
  unitId: Ids.UnitId,
  before: Events.UnitState,
  after: Events.UnitState,
) {
  if (BudgetUsage.holdsBudget(before) || !BudgetUsage.holdsBudget(after)) return;
  const unit = yield* readUnit(unitId);
  if (Option.isSome(unit)) yield* BudgetUsage.admitUnit(unitId, unit.value.limits);
});

export interface Opening {
  readonly runId: Ids.RunId;
  readonly containerId: string;
  readonly generation: number;
  readonly engineStartedAt: bigint;
  readonly span: RunSpan | null;
  readonly ready: boolean;
  readonly readyBy: number | null;
}

/** Opens the run and records its unit as running. A start recorded already stays as it is. */
export const openRun = Effect.fn("ReconcileRows.openRun")(function* (
  unitId: Ids.UnitId,
  run: Opening,
  at: number,
) {
  const sql = yield* WriteSql;
  yield* sql`
    UPDATE run SET exited_at = ${at}, cause = 'unknown'
    WHERE unit_id = ${unitId} AND exited_at IS NULL
      AND (container_id, engine_started_at)
        <> (${run.containerId}, ${run.engineStartedAt.toString()})
  `;
  yield* sql`
    INSERT INTO run
      (id, unit_id, container_id, generation, started_at, engine_started_at, oom_killed, first_seq,
        last_seq, ready_at, ready_by)
    VALUES (${run.runId}, ${unitId}, ${run.containerId}, ${run.generation},
      ${Number(run.engineStartedAt / 1_000_000n)}, ${run.engineStartedAt.toString()}, 0,
      ${run.span?.firstSeq ?? null}, ${run.span?.lastSeq ?? null}, ${run.ready ? at : null},
      ${run.ready ? null : run.readyBy})
    ON CONFLICT (container_id, engine_started_at) DO NOTHING
  `;
  // A stop asked for before this run, whose pass never came, is not for it.
  yield* endStopIntents(unitId, at);
  yield* followName(unitId, run.containerId);
  const state = yield* writeState(unitId, { state: "running", cause: null }, at);
  return [...state, ...(yield* Alerts.settleWaits(at))];
});

const endStopIntents = (unitId: Ids.UnitId, at: number) =>
  WriteSql.use(
    (sql) =>
      sql`UPDATE stop_intent SET ended_at = ${at} WHERE unit_id = ${unitId} AND ended_at IS NULL`,
  );

/** Keeps what the open run's readiness check answered, unless the run ended or is ready already. */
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
    WHERE id = ${runId} AND exited_at IS NULL AND ready_at IS NULL
    RETURNING id
  `;
  if (written.length === 0) return [];
  return [unitChanged(unitId, at), ...(seen.ready ? yield* Alerts.settleWaits(at) : [])];
});

/** Stops the clock of the open run's readiness wait, if one runs: the pass after it resumes goes on. */
export const pauseReadiness = Effect.fn("ReconcileRows.pauseReadiness")(function* (
  unitId: Ids.UnitId,
  at: number,
) {
  const sql = yield* WriteSql;
  const paused = yield* sql`
    UPDATE run SET paused_at = ${at}
    WHERE unit_id = ${unitId} AND exited_at IS NULL AND ready_at IS NULL AND paused_at IS NULL
      AND ready_by > ${at}
    RETURNING id
  `;
  return paused.length > 0;
});

/** Whether `runId` is still the open run of `containerId`. */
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

/** Records where a run's console lines are saved. Its list showed it without logs until then. */
export const placeRunLines = Effect.fn("ReconcileRows.placeRunLines")(function* (
  unitId: Ids.UnitId,
  run: { readonly containerId: string; readonly generation: number },
  span: RunSpan,
) {
  const sql = yield* WriteSql;
  const its = sql`unit_id = ${unitId} AND container_id = ${run.containerId}
    AND generation = ${run.generation}`;
  const unplaced = yield* sql`SELECT 1 FROM run WHERE ${its} AND first_seq IS NULL`;
  yield* sql`
    UPDATE run SET first_seq = coalesce(first_seq, ${span.firstSeq}),
      last_seq = nullif(max(coalesce(last_seq, -1), coalesce(${span.lastSeq}, -1)), -1)
    WHERE ${its}
  `;
  if (unplaced.length === 0) return [];
  const at = yield* Clock.currentTimeMillis;
  return [unitChanged(unitId, at)];
});

export const recordStopIntent = (
  unitId: Ids.UnitId,
  intent: { readonly containerId: string; readonly reason: string; readonly at: number },
) =>
  WriteSql.use(
    (sql) => sql`
      INSERT INTO stop_intent (unit_id, container_id, reason, recorded_at)
      VALUES (${unitId}, ${intent.containerId}, ${intent.reason}, ${intent.at})
    `,
  );

/** Readers see `unknown` for a unit recorded running until a pass has looked at the engine. */
export const unconfirmRunning = WriteSql.use(
  (sql) => sql`UPDATE unit SET observed_unconfirmed = 1 WHERE observed_state = 'running'`,
);

export const setWanted = (unitId: Ids.UnitId, wanted: "running" | "stopped", at: number) =>
  WriteSql.use(
    (sql) => sql`UPDATE unit SET wanted_state = ${wanted}, updated_at = ${at} WHERE id = ${unitId}`,
  );

export interface Recording {
  readonly read: Read;
  readonly plan: Decisions.Plan;
  /** The container that has the unit's name now. */
  readonly holder: string | null;
  readonly at: number;
  readonly runId: Ids.RunId;
  readonly spanOf: (run: {
    readonly containerId: string;
    readonly generation: number;
  }) => RunSpan | null;
}

const closeRun = (close: Decisions.Closing, span: RunSpan | null) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE run SET exited_at = ${close.exitedAt}, exit_code = ${close.exitCode},
        oom_killed = ${close.oomKilled ? 1 : 0}, cause = ${close.cause},
        first_seq = coalesce(first_seq, ${span?.firstSeq ?? null}),
        last_seq = nullif(max(coalesce(last_seq, -1), ${span?.lastSeq ?? -1}), -1)
      WHERE id = ${close.runId} AND exited_at IS NULL
    `,
  );

/** The record follows the unit's name: whatever container has it is the one applied. */
const followName = (unitId: Ids.UnitId, holder: string | null) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE unit SET applied_container_id = ${holder}, applied_spec_id = NULL,
        applied_config = NULL, applied_limits_json = NULL
      WHERE id = ${unitId} AND applied_container_id IS NOT ${holder}
    `,
  );

export const record = Effect.fn("ReconcileRows.record")(function* (recording: Recording) {
  const sql = yield* WriteSql;
  const { read: before, plan, holder, at, runId, spanOf } = recording;
  const { unitId, openRun: open } = before.rows;
  const state = plan.state?.state ?? before.rows.state;
  // One found running is not refused: it runs already.
  if (plan.adopt === null) yield* admitState(unitId, before.rows.state, state);
  if (plan.close !== null) {
    const { containerId } = plan.close;
    yield* closeRun(plan.close, spanOf({ containerId, generation: open?.generation ?? 0 }));
  }
  yield* followName(unitId, holder);
  const events: Array<Events.EventDraft> = [];
  if (plan.adopt !== null) {
    const span = spanOf(plan.adopt);
    events.push(...(yield* openRun(unitId, { ...plan.adopt, runId, span }, at)));
  } else if (plan.state !== null || before.unconfirmed) {
    const { cause } = plan.state ?? before.rows;
    events.push(...(yield* writeState(unitId, { state, cause }, at)));
  }
  if (plan.closeIntent) yield* endStopIntents(unitId, at);
  if (plan.action._tag === "stop" && before.rows.intent === null && open !== null) {
    const { containerId } = plan.action;
    yield* recordStopIntent(unitId, { containerId, reason: ENDED_CAUSE["planned stop"], at });
  }
  if (open !== null && plan.close === null && (plan.ready || plan.probe !== null)) {
    events.push(...(yield* recordReadiness(unitId, open.runId, plan, at)));
  }
  if (plan.resumedBy !== null) {
    yield* sql`
      UPDATE run SET ready_by = ${plan.resumedBy}, paused_at = NULL WHERE id = ${open?.runId ?? null}
    `;
  }
  // A node that restarted finds the same run late again.
  const late = plan.readyLate
    ? yield* sql`
        UPDATE run SET ready_late_at = ${at}
        WHERE id = ${open?.runId ?? null} AND ready_late_at IS NULL RETURNING id
      `
    : [];
  const told = yield* incidents(recording, late.length > 0);
  return [...events, ...told, ...(yield* Alerts.settleWaits(at))];
});

const NameRow = Schema.Struct({ name: Schema.String });

/** What a pass found that people should know: a History entry each, and an alert for most. */
const incidents = Effect.fn("ReconcileRows.incidents")(function* (
  { plan, read: before, at }: Recording,
  late: boolean,
) {
  const { unitId, openRun, state, intent, readiness } = before.rows;
  const events: Array<Events.EventDraft> = [];
  const note = (verb: HistoryVerbs.Verb, detail: Detail) =>
    Effect.map(appendHistory({ unitId, actor: SYSTEM, verb, detail, at }), (event) =>
      events.push(event),
    );
  const alert = Effect.fnUntraced(function* (
    about: Pick<Alerts.Raised, "kind" | "severity" | "related">,
    summary: (name: string) => string,
    detail: Detail,
  ) {
    const scope = Access.unitScope(unitId);
    const { name } = yield* ReadSql.use(
      (sql) => sql`SELECT name FROM unit WHERE id = ${unitId}`,
    ).pipe(Rows.one(NameRow));
    const raised = { ...about, summary: summary(name), detail: { unit: name, ...detail } };
    const event = yield* Alerts.raise({ ...raised, scope, subject: scope, at });
    events.push(event);
  });
  if (plan.close?.cause === "unknown") {
    const { runId, exitCode } = plan.close;
    yield* note("unit.exited.unknown", { runId, ...(exitCode === null ? {} : { exitCode }) });
  }
  if (plan.waitedOutFor.length > 0) {
    const dependencies = plan.waitedOutFor.length;
    yield* note("unit.start.waitTimedOut", { dependencies });
    yield* alert(
      { kind: "dependency_ready_timeout", severity: "warning", related: plan.waitedOutFor },
      (name) => Alerts.waitedOutSummary(name, dependencies),
      { dependencies },
    );
  }
  if (late) {
    yield* note("unit.ready.timedOut", { waitedMs: readiness.timeoutMs });
    yield* alert(
      { kind: "ready_timeout", severity: "warning" },
      (name) => `${name} runs, but is not ready after its readiness timeout.`,
      { probe: openRun?.probe?.detail ?? null },
    );
  }
  if (plan.state?.state === "halted" && state !== "halted") {
    const crashes = plan.memory.restart.crashes.length;
    yield* note("unit.halted", { crashes });
    yield* alert(
      { kind: "crash_loop_halted", severity: "critical" },
      (name) => `${name} keeps crashing: alloco stopped restarting it.`,
      { crashes },
    );
  }
  if (plan.action._tag === "stop" && intent === null) {
    yield* note("unit.stopped.drift", { containerId: plan.action.containerId });
  }
  return events;
});

/** A run that has lasted ends the alert its unit's crash loop raised. */
export const resolveHalt = (unitId: Ids.UnitId, at: number) =>
  Alerts.resolve("crash_loop_halted", Access.unitScope(unitId), at);

/** A unit's run, identified by the engine's start time. */
export interface UnitRun {
  readonly runId: Ids.RunId;
  readonly containerId: string;
  readonly generation: number;
  readonly engineStartedAt: bigint;
}

const ViewRow = Schema.Struct({
  unitId: Ids.UnitId,
  name: Schema.String,
  /** How many units start after it, directly or through others. */
  dependents: Schema.Int,
  wanted: Catalog.WantedState,
  state: Events.UnitState,
  /** Why it is in `state`; `null` while it runs as asked. */
  cause: Schema.NullOr(Schema.String),
  /** When `state` was recorded, in epoch milliseconds. */
  since: Schema.Int,
  containerId: Schema.NullOr(Schema.String),
  run: Schema.NullOr(
    Schema.fromJsonString(
      Schema.Struct({
        runId: Ids.RunId,
        containerId: Schema.String,
        generation: Schema.Int,
        engineStartedAt: Schema.BigIntFromString,
      }),
    ),
  ),
  readyAt: Schema.NullOr(Schema.Int),
});

export interface UnitView extends Schema.Schema.Type<typeof ViewRow> {
  /** A start has attached the console and not recorded its run yet, so it owns the console. */
  readonly starting: boolean;
}

export const views = (unitId?: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT u.id AS "unitId", u.name, u.wanted_state AS wanted, (
          WITH RECURSIVE dependent (id) AS (
            SELECT unit_id FROM unit_dependency WHERE starts_after_unit_id = u.id
            UNION SELECT d.unit_id FROM unit_dependency d
            JOIN dependent ON d.starts_after_unit_id = dependent.id
          ) SELECT count(*) FROM dependent WHERE id <> u.id
        ) AS dependents, coalesce(u.observed_state, 'new') AS state,
        u.observed_cause AS cause, coalesce(u.observed_at, 0) AS since,
        coalesce(r.container_id, u.applied_container_id) AS "containerId",
        CASE WHEN r.id IS NOT NULL THEN json_object('runId', r.id, 'containerId', r.container_id,
          'generation', r.generation, 'engineStartedAt', r.engine_started_at) END AS run,
        r.ready_at AS "readyAt"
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
