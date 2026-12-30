import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Result from "effect/Result";

import { type Problem, problemOf } from "../ui/problem.ts";

/** Long enough for the components of one screen, short enough not to be seen. */
const WINDOW = "10 millis";

const MOST = 100;

interface Asked<Q, A> {
  readonly query: Q;
  readonly answer: (exit: Exit.Exit<A, Problem>) => void;
  /** Done once its caller has its answer, or stopped waiting for one. */
  readonly left: Effect.Effect<void>;
}

const allLeft = (asked: ReadonlyArray<Pick<Asked<never, never>, "left">>) =>
  Effect.forEach(asked, ({ left }) => left, { concurrency: "unbounded", discard: true });

/**
 * What `read` answers for each hundred of `items`, by item. A hundred that fails takes none of the
 * others along.
 */
export const inHundreds = <Q, A, E, R>(
  items: ReadonlyArray<Q>,
  read: (
    items: Arr.NonEmptyReadonlyArray<Q>,
  ) => Effect.Effect<ReadonlyArray<readonly [Q, A]>, E, R>,
) =>
  Effect.map(
    Effect.forEach(
      Arr.chunksOf(items, MOST),
      (chunk) =>
        Effect.map(Effect.result(Effect.mapError(read(chunk), problemOf)), (result) =>
          Result.match(result, {
            onFailure: (problem) => chunk.map((item) => [item, Result.fail(problem)] as const),
            onSuccess: (found) => found.map(([item, a]) => [item, Result.succeed(a)] as const),
          }),
        ),
      { concurrency: 2 },
    ),
    (chunks) => HashMap.fromIterable<Q, Result.Result<A, Problem>>(chunks.flat()),
  );

/** Runs what several components ask for at once together, until none of them waits for it. */
export const batched = <Q, A>(
  run: (asked: Arr.NonEmptyReadonlyArray<Asked<Q, A>>) => Effect.Effect<void, Problem>,
) => {
  class Ask extends Request.TaggedClass("Ask")<
    { readonly query: Q; readonly left: Deferred.Deferred<void> },
    A,
    Problem
  > {}

  const resolver = RequestResolver.make<Ask>((entries) => {
    const asked = Arr.map(entries, (entry) => ({
      query: entry.request.query,
      answer: (exit: Exit.Exit<A, Problem>) => entry.completeUnsafe(exit),
      left: Deferred.await(entry.request.left),
    }));
    // Effect cancels a batch with its callers only until it starts.
    return Effect.raceFirst(run(asked), allLeft(asked));
  }).pipe(RequestResolver.setDelay(WINDOW));

  return (query: Q) =>
    Effect.suspend(() => {
      const left = Deferred.makeUnsafe<void>();
      return Effect.request(new Ask({ query, left }), resolver).pipe(
        Effect.onExit(() => Deferred.succeed(left, undefined)),
      );
    });
};

/**
 * Reads one thing by its ID, together with the others that are asked for at once. `many` leaves
 * out what it could not read, which `one` then asks for alone to learn why.
 */
export const batchedRead = <Id extends string, A, E, F>(reads: {
  readonly one: (id: Id) => Effect.Effect<A, E>;
  readonly many: (
    ids: Arr.NonEmptyReadonlyArray<Id>,
  ) => Effect.Effect<ReadonlyArray<readonly [Id, A]>, F>;
}) =>
  batched<Id, A>(
    Effect.fnUntraced(function* (asked) {
      const ids = Arr.dedupe(Arr.map(asked, ({ query }) => query));
      const found = yield* inHundreds(ids.length === 1 ? [] : ids, reads.many);
      const callersOf = (id: Id) => asked.filter(({ query }) => query === id);
      const settle = (id: Id, exit: Exit.Exit<A, Problem>) => {
        for (const { answer } of callersOf(id)) answer(exit);
      };
      for (const [id, result] of found) {
        settle(id, Result.match(result, { onFailure: Exit.fail, onSuccess: Exit.succeed }));
      }
      yield* Effect.forEach(
        ids.filter((id) => !HashMap.has(found, id)),
        (id) => {
          const alone = Effect.exit(Effect.mapError(reads.one(id), problemOf));
          const answered = Effect.map(alone, (exit) => settle(id, exit));
          return Effect.raceFirst(allLeft(callersOf(id)), answered);
        },
        { concurrency: 4, discard: true },
      );
    }),
  );
