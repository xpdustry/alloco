import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import { type Command, Query } from "effect/ui";

import { failureNotice, notice, Notices } from "../ui/notices.ts";
import { problemOf } from "../ui/problem.ts";

export interface Outcome {
  readonly done?: string;
  readonly refused: string;
  readonly invalidates?: ReadonlyArray<Query.Target>;
  /** For a command whose own invalidation ran when its screen was left, before the node had answered. */
  readonly invalidatesOnceLeft?: ReadonlyArray<Query.Target>;
}

const isScreenLeft = () =>
  typeof document !== "undefined" &&
  document.querySelector("[data-screen][inert], [data-page-content][inert]") !== null;

/** A screen on its way out would take the answer with it. Once it is gone, a notice tells instead. */
const untilStaying = Effect.suspend(() =>
  isScreenLeft()
    ? Effect.sleep("50 millis").pipe(Effect.repeat({ while: isScreenLeft }))
    : Effect.void,
);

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
                const running = yield* mutation.pipe(
                  Effect.tap(cache.invalidate(...(outcome.invalidates ?? []))),
                  Effect.interruptible,
                  Effect.forkIn(scope),
                );
                return yield* restore(
                  Effect.flatten(Effect.tap(Fiber.await(running), untilStaying)),
                ).pipe(
                  Effect.onInterrupt(() =>
                    Fiber.await(running).pipe(
                      Effect.tap(cache.invalidate(...(outcome.invalidatesOnceLeft ?? []))),
                      Effect.flatMap((exit) => tell(outcome, exit)),
                      Effect.forkIn(scope),
                    ),
                  ),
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
