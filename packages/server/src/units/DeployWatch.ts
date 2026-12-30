/**
 * What a deploy does on a server that rolls back: `hold` takes the server and its volumes for the
 * backup before the switch, and `watch` goes back to the previous image if the new one fails.
 */
import { Access, Catalog, Events, Ids, OperationSteps } from "@alloco/contract";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { fetchUnit } from "#catalog/UnitRows.ts";
import * as Alerts from "#ops/Alerts.ts";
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
  upToDate: Schema.BooleanFromBit,
  readyAt: Schema.NullOr(Schema.Int),
  late: Schema.BooleanFromBit,
  probe: Schema.NullOr(
    Schema.fromJsonString(Schema.Struct({ ok: Schema.Boolean, detail: Schema.String })),
  ),
  crashes: Schema.Int,
  /** Whether a run crashed that had been ready. */
  fell: Schema.BooleanFromBit,
});
type Seen = typeof SeenRow.Type;

/** The server and the runs it had since its image was put on it. */
const seenOf = Effect.fn("DeployWatch.seenOf")(function* (
  unitId: Ids.UnitId,
  operationId: Ids.OperationId,
) {
  const sql = yield* ReadSql;
  const crashed = sql`c.unit_id = u.id AND c.cause IN ('crash', 'after OOM')
    AND c.started_at >= max(src.deployed_at, o.created_at)`;
  return yield* sql`
    SELECT src.deploy_id AS "deployId", u.wanted_state AS wanted,
      CASE WHEN u.observed_unconfirmed = 0 THEN u.observed_state END AS state,
      EXISTS (SELECT 1 FROM unit_source p WHERE p.unit_id = u.id AND p.place = 'previous')
        AS "hasPrevious",
      EXISTS (SELECT 1 FROM operation_step s WHERE s.operation_id = o.id
        AND s.tag = ${OperationSteps.UNIT.deploy}
        AND json_extract(s.checkpoint_json, '$.state.upToDate')) AS "upToDate",
      r.ready_at AS "readyAt", r.ready_late_at IS NOT NULL AS late, r.ready_probe_json AS probe,
      (SELECT count(*) FROM run c WHERE ${crashed}) AS crashes,
      EXISTS (SELECT 1 FROM run c WHERE ${crashed} AND c.ready_at IS NOT NULL
        AND (c.ready_probe_json IS NOT NULL OR c.exited_at - c.started_at >= ${LASTING_MS}))
        AS fell
    FROM unit u JOIN operation o ON o.id = ${operationId}
    LEFT JOIN unit_source src ON src.unit_id = u.id AND src.place = 'current'
    LEFT JOIN run r ON r.id = u.observed_run_id AND r.exited_at IS NULL
    WHERE u.id = ${unitId} AND u.deleted_at IS NULL
  `.pipe(Rows.oneOption(SeenRow));
});

const troubleOf = ({ state, crashes, fell, late, readyAt, probe }: Seen) => {
  if (state === "halted" || crashes >= POLICY.haltAfter) return "keeps crashing";
  if (fell) return "crashed after it was ready";
  if (!late || readyAt !== null) return null;
  return `was not ready in time${probe === null ? "" : ` (${probe.detail})`}`;
};

const lastsMs = ({ probe }: Seen, watchMs: number) =>
  // Without a check, a run is ready as it starts.
  probe === null ? Math.max(watchMs, LASTING_MS) : watchMs;

type State = Machine.State<typeof Watch>;

export const make = Effect.fnUntraced(function* (options: {
  readonly putBack: Effect.Success<typeof DeployStep.make>["putBack"];
  /** Restarts a server on its saved spec, unless it runs it already. */
  readonly resume: (
    context: StepDefinitions.StepContext,
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, StepDefinitions.StepError>;
}) {
  const { putBack, resume } = options;
  const readDb = yield* ReadDb;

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
    }),
  });

  const look = Effect.fn("DeployWatch.look")(function* (
    state: State,
    operationId: Ids.OperationId,
    { unitId, watchMs, undo }: typeof WatchInput.Type,
  ) {
    const found = yield* seenOf(unitId, operationId);
    const now = yield* Clock.currentTimeMillis;
    if (Option.isNone(found)) return Watch.transition(state, GONE);
    const seen = found.value;
    const lasts = lastsMs(seen, state._tag === "restored" ? 0 : watchMs);
    return Watch.transition(state, {
      _tag: "Look",
      ours: seen.deployId === operationId,
      wanted: seen.wanted === "running",
      proven: seen.state === "running" && seen.readyAt !== null && now - seen.readyAt >= lasts,
      trouble: troubleOf(seen),
      // An image that was there already leaves nothing to undo.
      canUndo: undo && seen.hasPrevious && !seen.upToDate,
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
      const settledFrom = (from: State) =>
        readDb.read(look(from, operationId, input)).pipe(
          Effect.withTracerEnabled(false),
          Loops.repeat({
            until: (next: State) => next._tag !== from._tag,
            schedule: Schedule.spaced("1 second"),
          }),
        );

      const saved = yield* checkpoint.read;
      let state: State = Option.isSome(saved) ? saved.value : yield* enter({ _tag: "watching" });
      if (state._tag === "watching") {
        state = yield* settledFrom(state);
        if (state._tag === "undoing") yield* checkpoint.write(state);
      }
      if (state._tag === "undoing") {
        const undoing = state;
        const wanted = Effect.gen(function* () {
          const next = yield* look(undoing, operationId, input);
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

  return { hold, watch };
});

const GONE = {
  _tag: "Look",
  ours: true,
  wanted: false,
  proven: false,
  trouble: null,
  canUndo: false,
} as const;

const failed = (why: string) =>
  StepFailed.make({
    reason: `The new image ${why}`,
    rest: ["It is still on the server. Deploy a fix, or undo the deploy."],
  });

const replaced = () =>
  StepCancelled.make({ reason: "Another image was put on the server before this one was proven." });
