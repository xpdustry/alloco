import { Access, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { KnownSecrets } from "@alloco/runtime/engine/KnownSecrets.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import * as Environment from "./Environment.ts";

/** The secrets of one server and its project, as last read. */
interface Held {
  readonly unit: Ids.UnitId;
  values: ReadonlyArray<Redacted.Redacted<string>>;
  /** Whether `values` are all of them, as far as events told. */
  isCurrent: boolean;
  /** The last refresh that began: it alone may answer. */
  turn: number;
}

const isUnit = Schema.is(Ids.UnitId);
const isTenantScope = Schema.is(Access.TenantScope);

const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const bus = yield* EventBus.EventBus;
  const units = new Map<string, Held>();

  const refresh = Effect.fn("UnitSecrets.refresh")(
    function* (held: Held) {
      held.turn += 1;
      const { turn } = held;
      const { own, project } = yield* readDb.read(Environment.read(held.unit));
      const [values, unreadable] = yield* Effect.partition(
        Environment.secretsOf([...own, ...project]),
        ({ version }) => secrets.decryptVersion(version),
        { concurrency: 1 },
      );
      if (turn !== held.turn) return;
      held.values = values;
      held.isCurrent = unreadable.length === 0;
      if (held.isCurrent) return;
      yield* Effect.logWarning("a secret that cannot be read is not masked in output", {
        unitId: held.unit,
        error: unreadable[0],
      });
    },
    (refreshed, held) =>
      Effect.catch(refreshed, (error) => {
        held.isCurrent = false;
        return Effect.logWarning("changed secrets are not masked in output yet", {
          unitId: held.unit,
          error,
        });
      }),
  );

  const refreshAll = Effect.suspend(() =>
    Effect.forEach([...units.values()], refresh, { concurrency: 1, discard: true }),
  );

  const follow = (signal: EventBus.Signal) => {
    if (signal._tag === "overflow" || signal._tag === "reset") return refreshAll;
    if (signal._tag !== "event") return Effect.void;
    const { event } = signal;
    if (event.type === "resource.deleted") units.delete(event.resourceId ?? "");
    if (event.type !== "resource.changed" || event.data.kind !== "variables") return Effect.void;
    const place = isTenantScope(event.scope) ? Access.parseScope(event.scope) : undefined;
    if (place?.kind === "project") return refreshAll;
    const held = place?.kind === "unit" ? units.get(place.id) : undefined;
    return held === undefined ? Effect.void : refresh(held);
  };

  const signals = yield* bus.subscribe({});
  const listen = (from: typeof signals) =>
    Queue.take(from).pipe(Effect.flatMap(follow), Loops.forever, Effect.ignoreCause);
  // An overflowing subscription ends. What it dropped is read again once the next one listens.
  const again = Effect.scoped(
    Effect.flatMap(bus.subscribe({}), (next) => Effect.andThen(refreshAll, listen(next))),
  );
  yield* listen(signals).pipe(Effect.andThen(Loops.forever(again)), Background.forkScoped);

  return KnownSecrets.of({
    of: Effect.fn("UnitSecrets.of")(function* (unit) {
      if (!isUnit(unit)) return () => [];
      const held: Held = units.get(unit) ?? { unit, values: [], isCurrent: false, turn: 0 };
      units.set(unit, held);
      if (!held.isCurrent) yield* refresh(held);
      return () => held.values;
    }),
  });
});

export const layer = Layer.effect(KnownSecrets, make);
