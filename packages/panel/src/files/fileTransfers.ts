import type { Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

export const Transfer = Schema.Struct({
  label: Schema.String,
  fraction: Schema.NullOr(Schema.Finite),
  cancel: Schema.Literals(["none", "offered", "asked"]),
});
type Transfer = typeof Transfer.Type;

export type Report = (label: string, fraction?: number | null) => Effect.Effect<void>;

/** How long a transfer that was asked to stop can take to say how it ended. */
const CANCEL_PATIENCE = "1 minute";

/** Whether someone asked the running transfer to stop. How its work ends says whether it did. */
export interface Cancel {
  readonly isAsked: Effect.Effect<boolean>;
  readonly asked: Effect.Effect<void>;
}

const makeTransfers = Effect.gen(function* () {
  const current = yield* SubscriptionRef.make<Transfer | null>(null);
  const turn = yield* Semaphore.make(1);
  const returns = yield* PubSub.unbounded<ReadonlyArray<string>>();
  return { current, turn, returns };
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
        /** Said when no end is known long after a cancel. Without it, there is no cancel. */
        readonly unsure?: E;
      },
      work: (report: Report, cancel: Cancel) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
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
        cancel: (unitId) =>
          Effect.flatMap(RcMap.get(servers, unitId), ({ current }) =>
            SubscriptionRef.update(current, (running) =>
              running?.cancel === "offered" ? { ...running, cancel: "asked" as const } : running,
            ),
          ).pipe(Effect.scoped),
        run: Effect.fn("FileTransfers.run")(function* ({ unitId, label, unsure }, work) {
          const { current, turn } = yield* RcMap.get(servers, unitId);
          const report: Report = (next, fraction = null) =>
            SubscriptionRef.update(current, (running) => ({
              label: next,
              fraction,
              cancel: running?.cancel ?? (unsure === undefined ? "none" : "offered"),
            }));
          const isAsked = Effect.map(
            SubscriptionRef.get(current),
            (running) => running?.cancel === "asked",
          );
          const asked = SubscriptionRef.changes(current).pipe(
            Stream.filter((running) => running?.cancel === "asked"),
            Stream.runHead,
            Effect.asVoid,
          );
          return yield* report(label).pipe(
            Effect.andThen(work(report, { isAsked, asked })),
            Effect.raceFirst(
              unsure === undefined
                ? Effect.never
                : asked.pipe(
                    Effect.andThen(Effect.sleep(CANCEL_PATIENCE)),
                    Effect.andThen(Effect.fail(unsure)),
                  ),
            ),
            Effect.ensuring(SubscriptionRef.set(current, null)),
            turn.withPermits(1),
          );
        }, Effect.scoped),
      });
    }),
  );
}
