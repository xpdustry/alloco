import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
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

export class FileTransfers extends Context.Service<
  FileTransfers,
  {
    readonly changes: Stream.Stream<Transfer | null>;
    readonly cancel: Effect.Effect<void>;
    /** Paths that arrived without the workspace asking, from an Undo. */
    readonly returned: Stream.Stream<ReadonlyArray<string>>;
    readonly announce: (paths: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly run: <A, E, R>(
      options: { readonly label: string; readonly cancellable: boolean },
      work: (report: Report) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | FileProblem, R>;
  }
>()("panel/FileTransfers") {
  static readonly layer = Layer.effect(
    FileTransfers,
    Effect.gen(function* () {
      const current = yield* SubscriptionRef.make<Transfer | null>(null);
      const stop = yield* Ref.make<Deferred.Deferred<never, FileProblem> | null>(null);
      const turn = yield* Semaphore.make(1);
      const returns = yield* PubSub.unbounded<ReadonlyArray<string>>();

      return FileTransfers.of({
        changes: SubscriptionRef.changes(current),
        returned: Stream.fromPubSub(returns),
        announce: (paths) => Effect.asVoid(PubSub.publish(returns, paths)),
        cancel: Effect.gen(function* () {
          const running = yield* Ref.get(stop);
          if (running !== null)
            yield* Deferred.fail(running, fileProblem("Cancelled", null, { code: CANCELLED }));
        }),
        run: Effect.fn("FileTransfers.run")(function* ({ label, cancellable }, work) {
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
        }),
      });
    }),
  );
}
