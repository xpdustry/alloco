import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import { type Command, Query } from "effect/ui";

import { Navigation } from "../navigation/Navigation.ts";
import { failureNotice, notice, Notices } from "../ui/notices.ts";
import { problemOf } from "../ui/problem.ts";
import { Receipts } from "./Receipts.ts";

export interface Outcome {
  readonly done?: string;
  readonly refused: string;
  readonly invalidates?: ReadonlyArray<Query.Target>;
  /** Tells this command from the others its component waits for. */
  readonly receipt?: string;
  /** For a command whose own invalidation ran when its screen was left, before the node had answered. */
  readonly invalidatesOnceLeft?: ReadonlyArray<Query.Target>;
}

export class Mutations extends Context.Service<
  Mutations,
  {
    readonly run: <A, E, R>(
      outcome: Outcome,
      mutation: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("panel/Mutations") {
  static readonly layer = Layer.effect(
    Mutations,
    Effect.gen(function* () {
      const cache = yield* Query.Cache;
      const notices = yield* Notices;
      const { arrived } = yield* Navigation;
      const scope = yield* Effect.scope;

      const tell = <A, E>({ done, refused }: Outcome, exit: Exit.Exit<A, E>) => {
        if (Exit.isSuccess(exit))
          return done === undefined ? Effect.void : notices.post(notice("success", done));
        return Cause.hasInterruptsOnly(exit.cause)
          ? Effect.void
          : notices.post(failureNotice(refused, problemOf(exit.cause)));
      };

      return Mutations.of({
        run: Effect.fn("Mutations.run")(
          <A, E, R>(outcome: Outcome, mutation: Effect.Effect<A, E, R>) =>
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const receipts = yield* Effect.serviceOption(Receipts);
                const taken = yield* Deferred.make<boolean>();
                let held = false;
                const running = yield* mutation.pipe(
                  Effect.tap(cache.invalidate(...(outcome.invalidates ?? []))),
                  Effect.interruptible,
                  Effect.onExit(() => {
                    held = Option.exists(receipts, ({ hold }) => hold(outcome.receipt, taken));
                    return Effect.void;
                  }),
                  Effect.forkIn(scope),
                );
                yield* Effect.zip(Fiber.await(running), Deferred.await(taken)).pipe(
                  Effect.filterOrFail(([, took]) => !took),
                  Effect.tap(cache.invalidate(...(outcome.invalidatesOnceLeft ?? []))),
                  Effect.flatMap(([exit]) => tell(outcome, exit)),
                  Effect.ignore,
                  Effect.forkIn(scope),
                );
                const settle = (took: boolean) =>
                  Effect.suspend(() => (held ? Effect.void : Deferred.succeed(taken, took)));
                return yield* restore(Fiber.await(running)).pipe(
                  Effect.tap(restore(arrived).pipe(Effect.flatMap((waited) => settle(!waited)))),
                  Effect.onInterrupt(() => settle(false)),
                  Effect.flatten,
                );
              }),
            ),
        ),
      });
    }),
  );
}

export const lasting = <
  Self,
  Name extends string,
  Args,
  Success extends Schema.Top,
  Error extends Schema.Top,
  Group extends string,
>(
  command: Command.Service<Self, Name, Args, Success, false, Error, Group>,
  outcomeOf: (args: Args) => Outcome,
) =>
  command.toLayer(
    Effect.gen(function* () {
      const run = yield* command;
      const mutations = yield* Mutations;
      return (args: Args) => {
        const { invalidates } = command.make(args);
        return mutations.run({ ...outcomeOf(args), invalidatesOnceLeft: invalidates }, run(args));
      };
    }),
  );
