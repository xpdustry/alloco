import { Access, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { KnownSecrets } from "@alloco/runtime/engine/KnownSecrets.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import * as Environment from "./Environment.ts";

interface Held {
  readonly unit: Ids.UnitId;
  /** Those that `values` are of, or `undefined` until all of them could be read. */
  versions: string | undefined;
  values: ReadonlyArray<Redacted.Redacted<string>>;
  readonly now: () => Held["values"];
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

  const refresh = Effect.fn("ServerSecrets.refresh")(
    function* (held: Held) {
      held.turn += 1;
      const { turn } = held;
      const { own, project } = yield* readDb.read(Environment.read(held.unit));
      const entries = Environment.secretsOf([...own, ...project]);
      const versions = Arr.join(
        Arr.map(entries, ({ version }) => version),
        " ",
      );
      if (versions === held.versions) return;
      const [values, unreadable] = yield* Effect.partition(
        entries,
        ({ version }) => secrets.decryptVersion(version),
        { concurrency: 1 },
      );
      if (turn !== held.turn) return;
      held.values = values;
      held.versions = unreadable.length === 0 ? versions : undefined;
      if (unreadable.length > 0) {
        yield* Effect.logWarning("a secret that cannot be read is not masked in output", {
          unitId: held.unit,
          error: unreadable[0],
        });
      }
    },
    (refreshed, held) =>
      Effect.catch(refreshed, (error) => {
        held.versions = undefined;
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
    of: Effect.fn("ServerSecrets.of")(function* (unit) {
      if (!isUnit(unit)) return () => [];
      const held: Held = units.get(unit) ?? {
        unit,
        versions: undefined,
        values: [],
        now: () => held.values,
        turn: 0,
      };
      units.set(unit, held);
      if (held.versions === undefined) yield* refresh(held);
      return held.now;
    }),
  });
});

export const layer = Layer.effect(KnownSecrets, make);
