import { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { inspectUnitContainer } from "@alloco/runtime/engine/UnitContainer.ts";
import { ownedVolume } from "@alloco/runtime/engine/VolumePresence.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import * as Journal from "#ops/Journal.ts";
import { StepFailed } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as QuietVolume from "#storage/QuietVolume.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { UnitReconciler } from "./UnitReconciler.ts";

const UnitRow = Schema.Struct({
  kind: Schema.Literals(["app", "game"]),
  container: Schema.NullOr(Schema.String),
});

const NameRow = Schema.Struct({ name: Schema.String });

type RuntimeState = "running" | "paused" | "stopped";

/**
 * Quiescence strategy per operation type:
 * - `backup`: stops games (saving first) and pauses apps; leaves already-paused units frozen.
 * - `recipe`: stops all running units; leaves already-paused units frozen.
 * - `restore`: stops all units (even paused ones) because open file descriptors will be replaced.
 */
export type Quiescence = "backup" | "recipe" | "restore";

export interface QuietOptions {
  readonly allowed: Iterable<Ids.UnitId>;
  readonly how: Quiescence;
  readonly reason: string;
  /** Record prior writer states on the step before quiescing (false for restores, which resume in a dedicated step). */
  readonly record: boolean;
}

export const recordedOn = Effect.fn("VolumeMounters.recordedOn")(function* (
  readDb: ReadDb["Service"],
  context: { readonly operationId: Ids.OperationId; readonly stepIdx: number },
) {
  const operation = yield* readDb.read(Journal.readOperation(context.operationId));
  return Option.match(operation, {
    onNone: (): ReadonlyArray<Journal.WriterState> => [],
    onSome: (found) =>
      Arr.findFirst(found.steps, (step) => step.idx === context.stepIdx).pipe(
        Option.match({ onNone: () => [], onSome: (step) => step.writers }),
      ),
  });
});

export const mergeWriters = (
  earlier: ReadonlyArray<Journal.WriterState>,
  added: ReadonlyArray<Journal.WriterState>,
): ReadonlyArray<Journal.WriterState> => {
  const seen = new Set(Arr.map(earlier, (writer) => writer.writer));
  return [...earlier, ...Arr.filter(added, (writer) => !seen.has(writer.writer))];
};

export const earlierSteps = Effect.fn("VolumeMounters.earlierSteps")(function* <
  T extends string,
  I extends Schema.Codec<unknown, unknown>,
  C extends Schema.Codec<unknown, unknown>,
>(
  readDb: ReadDb["Service"],
  spec: StepDefinitions.StepSpec<T, I, C>,
  where: {
    readonly operationId: Ids.OperationId;
    readonly beforeIdx: number;
    readonly matches: (input: I["Type"]) => boolean;
  },
) {
  const operation = yield* readDb.read(Journal.readOperation(where.operationId));
  const steps = Option.match(operation, { onNone: () => [], onSome: (found) => found.steps });
  const matched: Array<{ readonly step: Journal.StepRecord; readonly input: I["Type"] }> = [];
  for (const candidate of steps) {
    if (candidate.tag !== spec.tag || candidate.idx >= where.beforeIdx) continue;
    const input = yield* spec.decodeInput(candidate.checkpoint.input);
    if (where.matches(input)) matched.push({ step: candidate, input });
  }
  return matched;
});

export const earlierStep = Effect.fn("VolumeMounters.earlierStep")(function* <
  T extends string,
  I extends Schema.Codec<unknown, unknown>,
  C extends Schema.Codec<unknown, unknown>,
>(
  readDb: ReadDb["Service"],
  spec: StepDefinitions.StepSpec<T, I, C>,
  where: {
    readonly operationId: Ids.OperationId;
    readonly beforeIdx: number;
    readonly matches: (input: I["Type"]) => boolean;
  },
) {
  const matched = yield* earlierSteps(readDb, spec, where);
  return Arr.last(matched);
});

export const earlierState = Effect.fn("VolumeMounters.earlierState")(function* <
  T extends string,
  I extends Schema.Codec<unknown, unknown>,
  C extends Schema.Codec<unknown, unknown>,
>(
  readDb: ReadDb["Service"],
  spec: StepDefinitions.StepSpec<T, I, C>,
  where: {
    readonly operationId: Ids.OperationId;
    readonly beforeIdx: number;
    readonly matches: (input: I["Type"]) => boolean;
  },
) {
  const matched = yield* earlierStep(readDb, spec, where);
  return Option.isSome(matched)
    ? yield* spec.decodeState(matched.value.step)
    : Option.none<C["Type"]>();
});

export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const reconciler = yield* UnitReconciler;

  const runtimeOf = Effect.fn("VolumeMounters.runtimeOf")(function* (unit: Ids.UnitId) {
    const row = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`SELECT kind, applied_container_id AS container FROM unit WHERE id = ${unit}`.pipe(
          Rows.oneOption(UnitRow),
        ),
      ),
    );
    const kind = Option.match(row, { onNone: () => "app" as const, onSome: (found) => found.kind });
    const recorded = Option.getOrNull(Option.flatMapNullishOr(row, (found) => found.container));
    const inspected = yield* inspectUnitContainer(engine, unit, recorded);
    const container: ContainerId | null = Option.getOrNull(
      Option.map(inspected, (found) => found.id),
    );
    const state = Option.match(inspected, {
      onNone: (): RuntimeState => "stopped",
      onSome: (found): RuntimeState =>
        found.state.paused ? "paused" : found.state.running ? "running" : "stopped",
    });
    return { kind, container, state };
  });

  const resume = Effect.fn("VolumeMounters.resume")(function* (
    operationId: Ids.OperationId,
    writer: Journal.WriterState,
  ) {
    if (writer.resumeTo !== "running") return;
    const unit = writer.writer;
    if (writer.quiesced === "stopped") {
      yield* reconciler.startFor(unit, { operationId });
      return;
    }
    yield* reconciler.unpauseFor(unit);
  });

  const resumeAll = Effect.fn("VolumeMounters.resumeAll")(function* (
    operationId: Ids.OperationId,
    writers: ReadonlyArray<Journal.WriterState>,
  ) {
    let firstFailure: Cause.Cause<Effect.Error<ReturnType<typeof resume>>> | undefined;
    for (const writer of writers) {
      const exit = yield* Effect.exit(resume(operationId, writer));
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterrupts(exit.cause)) return yield* Effect.failCause(exit.cause);
        if (firstFailure === undefined) firstFailure = exit.cause;
      }
    }
    if (firstFailure !== undefined) return yield* Effect.failCause(firstFailure);
  });

  const refuseReaders = Effect.fn("VolumeMounters.refuseReaders")(function* (
    readers: ReadonlyArray<Ids.UnitId>,
  ) {
    const rows = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`SELECT name FROM unit WHERE ${sql.in("id", readers)} ORDER BY name`.pipe(
          Rows.all(NameRow),
        ),
      ),
    );
    const one = rows.length === 1;
    const names = Arr.join(
      Arr.map(rows, (row) => row.name),
      ", ",
    );
    return yield* StepFailed.make({
      reason: `${names} still ${one ? "reads" : "read"} this volume, though ${one ? "its" : "their"} settings no longer mount it. Restart or stop ${one ? "it" : "them"}, then restore again.`,
    });
  });

  const survey = Effect.fn("VolumeMounters.survey")(function* (
    context: { readonly operationId: Ids.OperationId; readonly stepIdx: number },
    targets: ReadonlyArray<QuietVolume.Target>,
    options: Pick<QuietOptions, "allowed" | "how">,
  ) {
    yield* Effect.forEach(
      targets,
      (target) => ownedVolume(engine, target.engineVolume, target.volumeId),
      { concurrency: 1, discard: true },
    );
    const recorded = yield* readDb.read(AppliedContainers.all);
    const mounters = yield* QuietVolume.liveMounters(engine, targets, recorded, context);
    const { quiesce, blockers, readers } = QuietVolume.judge(mounters, {
      ...context,
      allowed: new Set(options.allowed),
    });
    yield* QuietVolume.refuseBlockers(blockers);
    if (options.how === "restore" && readers.length > 0) return yield* refuseReaders(readers);
    const units = Arr.dedupe(
      Arr.filterMap(quiesce, (mounter) =>
        mounter.unit === null || (mounter.state === "paused" && options.how !== "restore")
          ? Result.failVoid
          : Result.succeed(mounter.unit),
      ),
    );
    return yield* Effect.forEach(
      units,
      Effect.fnUntraced(function* (unit) {
        const runtime = yield* runtimeOf(unit);
        const quiesced: Journal.WriterState["quiesced"] =
          options.how === "backup" && runtime.kind !== "game" ? "paused" : "stopped";
        const state: Journal.WriterState = { writer: unit, quiesced, resumeTo: runtime.state };
        return state;
      }),
      { concurrency: 1 },
    );
  });

  const quiesceAll = Effect.fn("VolumeMounters.quiesceAll")(function* (
    holdUnit: StepDefinitions.StepContext["holdUnit"],
    writers: ReadonlyArray<Journal.WriterState>,
    reason: string,
  ) {
    for (const writer of writers) {
      const runtime = yield* runtimeOf(writer.writer);
      if (runtime.state === "stopped" || runtime.container === null) continue;
      if (writer.quiesced === "stopped") {
        const hold = yield* holdUnit(writer.writer);
        yield* reconciler.stopFor(hold, { reason });
      } else if (runtime.state === "running") {
        const hold = yield* holdUnit(writer.writer);
        yield* reconciler.pauseFor(hold);
      }
    }
  });

  /** Surveys live mounters, records writer states before touching them (if requested), and quiesces them. */
  const quiet = Effect.fn("VolumeMounters.quiet")(function* (
    context: StepDefinitions.StepContext,
    targets: ReadonlyArray<QuietVolume.Target>,
    options: QuietOptions,
  ) {
    const found = yield* survey(context, targets, options);
    const earlier = options.record ? yield* recordedOn(readDb, context) : [];
    const recorded = options.record ? mergeWriters(earlier, found) : [];
    if (recorded.length !== earlier.length) yield* context.recordWriterStates(recorded);
    yield* quiesceAll(context.holdUnit, found, options.reason);
    return recorded;
  });

  /** Runs `work` while `targets` are quiet and re-verifies quiescence afterward to catch concurrent mounters. */
  const whileQuiet = Effect.fn("VolumeMounters.whileQuiet")(function* <A, E, R>(
    context: StepDefinitions.StepContext,
    targets: ReadonlyArray<QuietVolume.Target>,
    options: QuietOptions,
    work: Effect.Effect<A, E, R>,
  ) {
    yield* quiet(context, targets, options);
    const done = yield* work;
    const recorded = yield* readDb.read(AppliedContainers.all);
    yield* QuietVolume.requireQuiet(
      engine,
      targets,
      {
        operationId: context.operationId,
        stepIdx: context.stepIdx,
        allowed: new Set(options.allowed),
      },
      recorded,
    );
    return done;
  });

  return { runtimeOf, resumeAll, survey, quiesceAll, quiet, whileQuiet };
});
