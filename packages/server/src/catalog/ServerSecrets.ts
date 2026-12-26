/** Follows the secrets of servers whose output the engine masks, their project's included. */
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import * as Environment from "./Environment.ts";

interface Held {
  readonly unit: Ids.UnitId;
  versions: ReadonlyArray<Ids.SecretVersionId>;
  values: ReadonlyArray<Redacted.Redacted<string>>;
  asked: number;
  answered: number;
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
      held.asked += 1;
      const turn = held.asked;
      const { own, project } = yield* readDb.read(Environment.read(held.unit));
      const versions = Arr.map(
        Environment.secretsOf([...own, ...project]),
        ({ version }) => version,
      );
      if (Arr.join(versions, " ") === Arr.join(held.versions, " ")) return;
      const opened = yield* Effect.forEach(
        versions,
        (version) => Effect.result(secrets.decryptVersion(version)),
        { concurrency: 1 },
      );
      // An answer that a later one overtook is out of date.
      if (turn < held.answered) return;
      held.answered = turn;
      held.versions = versions;
      held.values = Arr.filterMap(opened, (one) => one);
      const [unreadable] = Arr.filter(opened, Result.isFailure);
      if (unreadable !== undefined) {
        yield* Effect.logWarning("a secret that cannot be read is not masked in output", {
          unitId: held.unit,
          error: unreadable.failure,
        });
      }
    },
    (refreshed, { unit }) =>
      Effect.catch(refreshed, (error) =>
        Effect.logWarning("changed secrets are not masked in output yet", { unitId: unit, error }),
      ),
  );

  const refreshAll = Effect.suspend(() =>
    Effect.forEach([...units.values()], refresh, { concurrency: 1, discard: true }),
  );

  const follow = (signal: EventBus.Signal) => {
    if (signal._tag === "overflow" || signal._tag === "reset") return refreshAll;
    if (signal._tag !== "event" || signal.event.type !== "resource.changed") return Effect.void;
    const { scope } = signal.event;
    const place = isTenantScope(scope) ? Access.parseScope(scope) : undefined;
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
      const known = units.get(unit);
      const held = known ?? { unit, versions: [], values: [], asked: 0, answered: 0 };
      units.set(unit, held);
      if (held.answered === 0) yield* refresh(held);
      return () => held.values;
    }),
  });
});

export const layer = Layer.effect(KnownSecrets, make);
