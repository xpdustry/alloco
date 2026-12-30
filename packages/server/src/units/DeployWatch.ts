/**
 * What a deploy does on a server that rolls back: `hold` takes the server and its volumes for the
 * backup before the switch, and `watch` goes back to the previous image if the new one fails.
 */
import { Access, Catalog, Events, Ids, OperationSteps } from "@alloco/contract";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { fetchUnit } from "#catalog/UnitRows.ts";
import * as Alerts from "#ops/Alerts.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { StepCancelled, StepFailed } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { writersOf } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { restoredData, undoingData, Watch } from "./DeployLifecycle.ts";
import type * as DeployStep from "./DeployStep.ts";
import { POLICY } from "./reconciler/Restart.ts";
import type { UnitReconciler } from "./UnitReconciler.ts";
import { LASTING_MS } from "./UnitSources.ts";

const HoldInput = Schema.Struct({ unitId: Ids.UnitId, volumes: Schema.Array(Ids.VolumeId) });

const WatchInput = Schema.Struct({
  unitId: Ids.UnitId,
  watchMs: Schema.Int,
  /** `false` where the deploy asked to leave a failed image in place. */
  undo: Schema.Boolean,
  workerImage: Schema.String,
});

const Checkpoint = Schema.Union([
  Schema.TaggedStruct("watching", {}),
  Schema.TaggedStruct("undoing", undoingData),
  Schema.TaggedStruct("restored", restoredData),
]);

export const specs = {
  hold: StepDefinitions.spec(OperationSteps.UNIT.hold, HoldInput, Schema.Never),
  watch: StepDefinitions.spec(OperationSteps.UNIT.watch, WatchInput, Checkpoint),
};

const SeenRow = Schema.Struct({
  deployId: Schema.NullOr(Ids.OperationId),
  wanted: Catalog.WantedState,
  state: Schema.NullOr(Events.UnitState),
  hasPrevious: Schema.BooleanFromBit,
  /** Whether the deploy brought another image, not another name for the one that ran. */
  isNew: Schema.BooleanFromBit,
  runId: Schema.NullOr(Ids.RunId),
  readyAt: Schema.NullOr(Schema.Int),
  late: Schema.BooleanFromBit,
  probe: Schema.NullOr(
    Schema.fromJsonString(Schema.Struct({ ok: Schema.Boolean, detail: Schema.String })),
  ),
  crashes: Schema.Int,
  /** Whether a run crashed only after it had passed the watch. */
  outlasted: Schema.BooleanFromBit,
  failedStarts: Schema.Int,
  startError: Schema.NullOr(Schema.String),
  ran: Schema.BooleanFromBit,
  /** Whether a run crashed that had been ready. */
  fell: Schema.BooleanFromBit,
});
type Seen = typeof SeenRow.Type;

/** Without a check, a run is ready as it starts. */
const unprobedMs = (watchMs: number) => Math.max(watchMs, LASTING_MS);

/** The server and the runs it had since its image was put on it. */
const seenOf = Effect.fn("DeployWatch.seenOf")(function* (
  unitId: Ids.UnitId,
  operationId: Ids.OperationId,
  watchMs: number,
  /** The run whose last check failed: having run long enough proves nothing for it. */
  failing: Ids.RunId | null,
) {
  const sql = yield* ReadSql;
  const since = sql`max(src.deployed_at, o.created_at)`;
  const crashed = sql`c.unit_id = u.id AND c.cause IN ('crash', 'after OOM')
    AND c.started_at >= src.deployed_at AND c.exited_at >= o.created_at`;
  // The deploy that brought it was still watching it when this one asked for it again.
  const unproven = sql`EXISTS (
    SELECT 1 FROM operation l
    JOIN operation_step s ON s.operation_id = l.id AND s.tag = ${OperationSteps.UNIT.watch}
    WHERE l.scope = o.scope AND l.id <> o.id AND s.state <> 'pending'
      AND l.state <> 'done'
      AND l.created_at <= src.deployed_at
      AND (l.finished_at IS NULL OR l.finished_at > o.created_at)
  )`;
  const failedStart = sql`h.place = 'unit:' || u.id AND h.verb = 'unit.start.failed' AND h.at >= ${since}`;
  return yield* sql`
    SELECT src.deploy_id AS "deployId", u.wanted_state AS wanted,
      CASE WHEN u.observed_unconfirmed = 0 THEN u.observed_state END AS state,
      EXISTS (SELECT 1 FROM unit_source p WHERE p.unit_id = u.id AND p.place = 'previous')
        AS "hasPrevious",
      coalesce(src.deployed_at >= o.created_at OR ${unproven}, 0) AS "isNew",
      r.id AS "runId", r.ready_at AS "readyAt", r.ready_late_at IS NOT NULL AS late, r.ready_probe_json AS probe,
      (SELECT count(*) FROM run c WHERE ${crashed}) AS crashes,
      EXISTS (SELECT 1 FROM run c WHERE ${crashed} AND c.id IS NOT ${failing}
        AND c.exited_at - c.ready_at >=
        CASE WHEN c.ready_probe_json IS NULL THEN ${unprobedMs(watchMs)} ELSE ${watchMs} END)
        AS outlasted,
      (SELECT count(*) FROM history_entry h WHERE ${failedStart}) AS "failedStarts",
      (SELECT json_extract(h.detail_json, '$.reason') FROM history_entry h WHERE ${failedStart}
        ORDER BY h.seq DESC LIMIT 1) AS "startError",
      EXISTS (SELECT 1 FROM run c WHERE c.unit_id = u.id AND c.started_at >= ${since}) AS ran,
      EXISTS (SELECT 1 FROM run c WHERE ${crashed} AND c.ready_at IS NOT NULL
        AND (c.ready_probe_json IS NOT NULL OR c.exited_at - c.started_at >= ${LASTING_MS}))
        AS fell
    FROM unit u JOIN operation o ON o.id = ${operationId}
    LEFT JOIN unit_source src ON src.unit_id = u.id AND src.place = 'current'
    LEFT JOIN run r ON r.id = u.observed_run_id AND r.exited_at IS NULL
    WHERE u.id = ${unitId} AND u.deleted_at IS NULL
  `.pipe(Rows.oneOption(SeenRow));
});

/** One can fail for a reason that passes, such as a volume that is busy. */
const FAILED_STARTS = 2;

const troubleOf = (seen: Seen) => {
  const { state, crashes, fell, late, readyAt, probe, failedStarts, startError } = seen;
  if (state === "halted" || crashes >= POLICY.haltAfter) return "keeps crashing";
  if (fell) return "crashed after it was ready";
  if (failedStarts >= FAILED_STARTS && state !== "running") {
    return `could not start${startError === null ? "" : ` (${startError})`}`;
  }
  if (!late || readyAt !== null) return null;
  return `was not ready in time${probe === null ? "" : ` (${probe.detail})`}`;
};

const lastsMs = ({ probe }: Seen, watchMs: number) =>
  probe === null ? unprobedMs(watchMs) : watchMs;

type State = Machine.State<typeof Watch>;

const CHECK_EVERY_MS = 5000;
/** One can fail under load. */
const FAILED_CHECKS = 3;

/** What the engine and the readiness check say of the run. The store keeps what it saw last. */
interface Health {
  readonly good: boolean;
  readonly trouble: string | null;
  /** The run whose last check failed. */
  readonly failing: Ids.RunId | null;
}
const UNSEEN: Health = { good: false, trouble: null, failing: null };
const GOOD: Health = { good: true, trouble: null, failing: null };

export const make = Effect.fnUntraced(function* (options: {
  readonly putBack: Effect.Success<typeof DeployStep.make>["putBack"];
  /** Restarts a server on its saved spec, unless it runs it already. */
  readonly resume: (
    context: StepDefinitions.StepContext,
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, StepDefinitions.StepError>;
  readonly healthOf: UnitReconciler["Service"]["healthOf"];
}) {
  const { putBack, healthOf } = options;
  const readDb = yield* ReadDb;
  const startLocks = yield* VolumeStartLocks;

  /** Leaves a start that failed to the watch: the reconciler tries it again. */
  const resume = Effect.fn("DeployWatch.resume")(function* (
    context: StepDefinitions.StepContext,
    unitId: Ids.UnitId,
  ) {
    yield* options
      .resume(context, unitId)
      .pipe(
        Effect.catch((error) =>
          Effect.flatMap(readDb.read(seenOf(unitId, context.operationId, 0, null)), (seen) =>
            Option.exists(seen, ({ failedStarts }) => failedStarts > 0)
              ? Effect.void
              : Effect.fail(error),
          ),
        ),
      );
  });

  const hold = StepDefinitions.define(specs.hold, {
    run: Effect.fn("DeployWatch.hold")(function* (context, { unitId, volumes }) {
      yield* context.commitStepData(
        Effect.as(Locks.releaseBuildSlot(context.operationId), { result: undefined }),
      );
      const writers = yield* readDb.read(Effect.forEach(volumes, writersOf, { concurrency: 1 }));
      const units = Arr.map(Arr.flatten(writers), (writer) => writer.unitId);
      const keys = [
        ...Arr.map(Arr.dedupe([unitId, ...units]), Locks.unitLock),
        ...Arr.map(volumes, Locks.volumeLock),
      ];
      const wanted = fetchUnit(unitId).pipe(
        Effect.catchTags({
          NotFound: () => Effect.fail(StepCancelled.make({ reason: "The server is gone." })),
        }),
      );
      yield* Locks.waitFor(context, keys, wanted, "500 millis").pipe(
        Effect.provideService(ReadDb, readDb),
      );
      // The locks refuse new starts: this waits for one that was past its checks.
      yield* startLocks.withVolumes(volumes, Effect.void);
    }),
  });

  const look = Effect.fn("DeployWatch.look")(function* (
    state: State,
    operationId: Ids.OperationId,
    { unitId, watchMs, undo }: typeof WatchInput.Type,
    health: Health,
  ) {
    const wantedMs = state._tag === "restored" ? 0 : watchMs;
    const found = yield* seenOf(unitId, operationId, wantedMs, health.failing);
    const now = yield* Clock.currentTimeMillis;
    if (Option.isNone(found)) return Watch.transition(state, GONE);
    const seen = found.value;
    const ran = seen.ran || seen.failedStarts > 0;
    const lasts = lastsMs(seen, wantedMs);
    const lasting =
      health.good &&
      seen.state === "running" &&
      seen.readyAt !== null &&
      now - seen.readyAt >= lasts;
    const proven = lasting || seen.outlasted;
    // Another run may have replaced it while it was asked.
    const sick = health.failing === seen.runId ? health.trouble : null;
    return Watch.transition(state, {
      _tag: "Look",
      ours: seen.deployId === operationId,
      // One that waits for its dependencies takes the image once they are up.
      wanted: seen.wanted === "running" && (ran || seen.state !== "waiting"),
      ran,
      proven,
      trouble: proven ? null : (troubleOf(seen) ?? sick),
      canUndo: undo && seen.hasPrevious && seen.isNew,
    });
  });

  const watch = StepDefinitions.define(specs.watch, {
    run: Effect.fn("DeployWatch.watch")(function* (context, input, checkpoint) {
      const { operationId } = context;
      const { unitId, workerImage } = input;
      const scope = Access.unitScope(unitId);
      // People can stop, start or deploy the server meanwhile.
      const enter = (state: typeof Checkpoint.Type) =>
        checkpoint.commit(
          Effect.succeed({ result: state, checkpoint: state, releasesLocks: true }),
        );
      // The same request can ask for an image pushed since, so it is no repeat of this one.
      const begin = checkpoint.commit(
        Effect.as(Journal.forgetRequest(operationId), {
          result: { _tag: "watching" } as const,
          checkpoint: { _tag: "watching" } as const,
          releasesLocks: true,
        }),
      );
      const settledFrom = Effect.fnUntraced(function* (from: State) {
        let failures = 0;
        let askedAt = 0;
        let askedRun: Ids.RunId | null = null;
        const unseen = (): Health => ({ ...UNSEEN, failing: failures > 0 ? askedRun : null });
        const check = Effect.fnUntraced(function* () {
          askedAt = yield* Clock.currentTimeMillis;
          const health = yield* healthOf(unitId).pipe(
            Effect.orElseSucceed(() => ({ _tag: "unknown" }) as const),
          );
          if (health._tag === "unknown") return unseen();
          if (health.runId !== askedRun) failures = 0;
          askedRun = health.runId;
          failures = health._tag === "healthy" ? 0 : failures + 1;
          if (health._tag === "healthy") return GOOD;
          return failures < FAILED_CHECKS
            ? unseen()
            : { ...unseen(), trouble: `stopped passing its readiness check (${health.detail})` };
        });
        const step = Effect.gen(function* () {
          const next = yield* readDb.read(look(from, operationId, input, GOOD));
          const now = yield* Clock.currentTimeMillis;
          const settles = next._tag !== from._tag;
          const isDue = now - askedAt >= CHECK_EVERY_MS || (settles && failures === 0);
          if (!isDue && !settles) return next;
          const health = isDue ? yield* check() : unseen();
          return yield* readDb.read(look(from, operationId, input, health));
        });
        return yield* step.pipe(
          Effect.withTracerEnabled(false),
          Loops.repeat({
            until: (next: State) => next._tag !== from._tag,
            schedule: Schedule.spaced("1 second"),
          }),
        );
      });

      const saved = yield* checkpoint.read;
      let state: State = Option.isSome(saved) ? saved.value : yield* begin;
      if (state._tag === "watching") {
        state = yield* settledFrom(state);
        if (state._tag === "undoing") yield* checkpoint.write(state);
      }
      if (state._tag === "undoing") {
        const undoing = state;
        const wanted = Effect.gen(function* () {
          const next = yield* look(undoing, operationId, input, UNSEEN);
          if (next._tag === "failed") return yield* failed(next.why);
          if (next._tag !== "undoing") return yield* replaced();
        });
        const { image, write } = yield* putBack(context, { unitId, workerImage }, wanted);
        const next = Watch.transition(undoing, { _tag: "PutBack", image });
        if (next._tag !== "restored") return yield* Effect.die("Missing undo decision");
        yield* checkpoint.commit(
          Effect.gen(function* () {
            const written = yield* write;
            const { unit } = yield* fetchUnit(unitId);
            const raised = yield* Alerts.raise({
              kind: "deploy_rolled_back",
              severity: "warning",
              scope,
              subject: scope,
              summary: `Alloco undid the last deploy of ${unit.name}: the new image ${undoing.why}.`,
              detail: { unit: unit.name, why: undoing.why, operation: operationId },
              at: yield* Clock.currentTimeMillis,
            });
            return { result: undefined, checkpoint: next, events: [...written, raised] };
          }),
        );
        state = next;
      }
      if (state._tag === "restored" && !state.restarted) {
        yield* resume(context, unitId);
        const next = Watch.transition(state, { _tag: "Restarted" });
        if (next._tag !== "restored") return yield* Effect.die("Missing restart");
        state = yield* enter(next);
      }
      if (state._tag === "restored") state = yield* settledFrom(state);
      if (state._tag === "failed") return yield* failed(state.why);
      if (state._tag === "replaced") return yield* replaced();
      if (state._tag === "stopped") return yield* stopped();
      if (state._tag !== "returned") return;
      const { why, image, trouble } = state;
      return yield* StepFailed.make({
        reason: `The new image ${why}`,
        rest: [
          trouble === null
            ? `The server went back to ${image}.`
            : `The server went back to ${image}, but that one ${trouble} too.`,
          "Its volumes keep what the new image wrote.",
        ],
      });
    }),
  });

  return { hold, watch, resume };
});

const GONE = {
  _tag: "Look",
  ours: true,
  wanted: false,
  ran: true,
  proven: false,
  trouble: null,
  canUndo: false,
} as const;

const failed = (why: string) =>
  StepFailed.make({
    reason: `The new image ${why}`,
    rest: ["It is still on the server. Deploy a fix, or undo the deploy."],
  });

const stopped = () =>
  StepCancelled.make({ reason: "The server was stopped before the new image was proven." });

const replaced = () =>
  StepCancelled.make({ reason: "Another image was put on the server before this one was proven." });
