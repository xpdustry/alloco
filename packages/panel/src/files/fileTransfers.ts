import type { Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { CANCELLED, type FileProblem, fileProblem } from "./fileProblem.ts";

export const Transfer = Schema.Struct({
  label: Schema.String,
  fraction: Schema.NullOr(Schema.Finite),
  cancellable: Schema.Boolean,
});
type Transfer = typeof Transfer.Type;

export type Report = (label: string, fraction?: number | null) => Effect.Effect<void>;

const makeTransfers = Effect.gen(function* () {
  const current = yield* SubscriptionRef.make<Transfer | null>(null);
  const stop = yield* Ref.make<Deferred.Deferred<never, FileProblem> | null>(null);
  const turn = yield* Semaphore.make(1);
  const returns = yield* PubSub.unbounded<ReadonlyArray<string>>();
  return { current, stop, turn, returns };
});

/** What each server's files are going through, one transfer at a time per server. */
export class FileTransfers extends Context.Service<
  FileTransfers,
  {
    readonly changes: (unitId: Ids.UnitId) => Stream.Stream<Transfer | null>;
    readonly cancel: (unitId: Ids.UnitId) => Effect.Effect<void>;
    /** Paths that arrived without the workspace asking, from an Undo. */
    readonly returned: (unitId: Ids.UnitId) => Stream.Stream<ReadonlyArray<string>>;
    readonly announce: (unitId: Ids.UnitId, paths: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly run: <A, E, R>(
      options: {
        readonly unitId: Ids.UnitId;
        readonly label: string;
        readonly cancellable: boolean;
      },
      work: (report: Report) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | FileProblem, R>;
  }
>()("panel/FileTransfers") {
  static readonly layer = Layer.effect(
    FileTransfers,
    Effect.gen(function* () {
      const servers = yield* RcMap.make({ lookup: () => makeTransfers });

      return FileTransfers.of({
        changes: (unitId) =>
          Stream.unwrap(
            Effect.map(RcMap.get(servers, unitId), ({ current }) =>
              SubscriptionRef.changes(current),
            ),
          ),
        returned: (unitId) =>
          Stream.unwrap(
            Effect.map(RcMap.get(servers, unitId), ({ returns }) => Stream.fromPubSub(returns)),
          ),
        announce: (unitId, paths) =>
          Effect.flatMap(RcMap.get(servers, unitId), ({ returns }) =>
            Effect.asVoid(PubSub.publish(returns, paths)),
          ).pipe(Effect.scoped),
        cancel: Effect.fn("FileTransfers.cancel")(function* (unitId) {
          const { stop } = yield* RcMap.get(servers, unitId);
          const running = yield* Ref.get(stop);
          if (running !== null)
            yield* Deferred.fail(running, fileProblem("Cancelled", null, { code: CANCELLED }));
        }, Effect.scoped),
        run: Effect.fn("FileTransfers.run")(function* ({ unitId, label, cancellable }, work) {
          const { current, stop, turn } = yield* RcMap.get(servers, unitId);
          const cancelled = yield* Deferred.make<never, FileProblem>();
          const report: Report = (next, fraction = null) =>
            SubscriptionRef.set(current, { label: next, fraction, cancellable });
          return yield* report(label).pipe(
            Effect.andThen(cancellable ? Ref.set(stop, cancelled) : Effect.void),
            Effect.andThen(Effect.raceFirst(work(report), Deferred.await(cancelled))),
            Effect.ensuring(
              Effect.andThen(Ref.set(stop, null), SubscriptionRef.set(current, null)),
            ),
            turn.withPermits(1),
          );
        }, Effect.scoped),
      });
    }),
  );
}
