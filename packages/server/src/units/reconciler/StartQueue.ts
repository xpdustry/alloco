/**
 * The node's queue of automatic starts. A unit whose pass finds it may start without anybody
 * having asked marks itself `queued` in its supervision memory; this grants the free start slots
 * to the queued units that rank first and wakes them. A slot is the memory's `held`, with the
 * deadline its grant set. The unit's own passes give it back once its run is ready or the start
 * is off; past its deadline it counts as free whatever became of the unit's passes or its launch,
 * and is taken back here.
 */
import { Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { edges } from "#catalog/UnitRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import * as StartOrder from "../StartOrder.ts";
import * as StartSettings from "../StartSettings.ts";
import { released } from "./StartSlot.ts";
import * as Supervision from "./Supervision.ts";

/**
 * How long the first grants after the engine is watched again wait for every unit's pass. Past
 * it, a unit whose pass is stuck no longer keeps the others from starting.
 */
const GATHER = Duration.seconds(10);

const Named = Schema.Struct({ id: Ids.UnitId, name: Schema.String });

interface Hooks {
  readonly memories: Map<Ids.UnitId, Supervision.Memory>;
  readonly wake: (unitId: Ids.UnitId) => Effect.Effect<void>;
  /** The monotonic clock the memories' deadlines are on, in milliseconds. */
  readonly mono: Effect.Effect<number>;
}

export const make = Effect.fn("StartQueue.make")(function* (hooks: Hooks) {
  const readDb = yield* ReadDb;
  const logger = yield* Logger;
  const timer = yield* FiberHandle.make();
  const expiry = yield* FiberHandle.make();
  /**
   * The units whose pass is awaited before any slot is granted, so that the first slots go by
   * rank and not to whichever units passed first.
   */
  const awaited = new Set<Ids.UnitId>();
  let gathering = false;

  const slotted = (slot: Supervision.Memory["slot"]["_tag"]) =>
    Arr.filterMap(Array.from(hooks.memories), ([unitId, memory]) =>
      memory.slot._tag === slot ? Result.succeed(unitId) : Result.failVoid,
    );

  const holders = (at: number) =>
    Arr.filter(slotted("held"), (unitId) =>
      Supervision.holdsSlot(hooks.memories.get(unitId) ?? Supervision.EMPTY, at),
    );

  const facts = (queued: ReadonlyArray<Ids.UnitId>) =>
    readDb.read(
      Effect.gen(function* () {
        const sql = yield* ReadSql;
        return {
          settings: yield* StartSettings.read,
          all: yield* edges,
          named: yield* sql`SELECT id, name FROM unit WHERE ${sql.in("id", queued)}`.pipe(
            Rows.all(Named),
          ),
        };
      }),
    );

  /**
   * Gives the free slots to the queued units that rank first, and wakes them to start. Never
   * interrupted half-way: a unit given a slot is always woken.
   */
  const grantFree: Effect.Effect<ReadonlyArray<Ids.UnitId>> = Effect.gen(function* () {
    const queued = slotted("queued");
    if (gathering || queued.length === 0) return [];
    const { settings, all, named } = yield* facts(queued);
    const order = StartOrder.startQueue(
      Arr.map(named, (unit) => ({ unitId: unit.id, name: unit.name })),
      all,
    );
    const at = yield* hooks.mono;
    // Counted and granted without yielding in between: no other grant can hand out the same slot.
    const free = Math.max(0, settings.maxConcurrentStarts - holders(at).length);
    const granted = Arr.take(
      Arr.filter(order, (unitId) => hooks.memories.get(unitId)?.slot._tag === "queued"),
      free,
    );
    for (const unitId of granted) {
      const memory = hooks.memories.get(unitId);
      if (memory !== undefined) hooks.memories.set(unitId, Supervision.granted(memory, at));
    }
    yield* Effect.forEach(granted, hooks.wake, { concurrency: 1, discard: true });
    return granted;
  }).pipe(
    Effect.catch((error) =>
      Effect.as(logger.emit("unit.startQueue.failed", { reason: error._tag }, "warn"), []),
    ),
    Effect.uninterruptible,
  );

  /** Takes back the slots whose deadline passed; their units are woken to see where they stand. */
  const takeBack = Effect.gen(function* () {
    const at = yield* hooks.mono;
    const holding = new Set(holders(at));
    const overdue = Arr.filter(slotted("held"), (unitId) => !holding.has(unitId));
    for (const unitId of overdue) {
      const memory = hooks.memories.get(unitId);
      if (memory !== undefined)
        hooks.memories.set(unitId, { ...memory, slot: released(memory.slot, at) });
    }
    yield* Effect.forEach(overdue, hooks.wake, { concurrency: 1, discard: true });
  }).pipe(Effect.uninterruptible);

  /** Sleeps to each held slot's deadline in turn, until no slot is held. */
  const expiring = Effect.gen(function* () {
    const deadlines = Arr.filterMap(slotted("held"), (unitId) =>
      Result.fromNullishOr(hooks.memories.get(unitId)?.slot.readyBy, () => undefined),
    );
    if (deadlines.length === 0) return true;
    const left = Math.min(...deadlines) - (yield* hooks.mono);
    if (left > 0) yield* Effect.sleep(Duration.millis(left));
    yield* takeBack;
    yield* grantFree;
    return false;
  }).pipe(Loops.repeat({ until: (none) => none }));

  /** Grants the free slots; a slot granted has its deadline watched from here on. */
  const grant: Effect.Effect<void> = Effect.flatMap(grantFree, (granted) =>
    granted.length === 0 ? Effect.void : Effect.asVoid(Background.runOnly(expiry)(expiring)),
  );

  const gathered = Effect.suspend(() => {
    gathering = false;
    awaited.clear();
    return grant;
  });

  /**
   * Grants nothing until each of `units` has had a pass, or `GATHER` at the latest: at boot, and
   * whenever the engine is watched again, every unit may want to start at once.
   */
  const gather = (units: Iterable<Ids.UnitId>) =>
    Effect.suspend(() => {
      awaited.clear();
      for (const unitId of units) awaited.add(unitId);
      if (awaited.size === 0) return Effect.andThen(FiberHandle.clear(timer), gathered);
      gathering = true;
      const latest = Effect.andThen(Effect.sleep(GATHER), gathered);
      // A gathering under way keeps its own end: the stream opening again and again adds units
      // to wait for, never time.
      return Effect.asVoid(Background.runOnly(timer, { onlyIfMissing: true })(latest));
    });

  /** A pass over the unit ended, however it went, or the unit is gone. */
  const passed = (unitId: Ids.UnitId) =>
    Effect.suspend(() => {
      awaited.delete(unitId);
      if (!gathering || awaited.size > 0) return grant;
      return Effect.andThen(FiberHandle.clear(timer), gathered);
    });

  return {
    grant,
    gather,
    passed,
  };
});
