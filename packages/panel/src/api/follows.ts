import type { Ids } from "@alloco/contract";
import type * as Duration from "effect/Duration";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

import { problemOf } from "../ui/problem.ts";
import { EVERYTHING, type Topic } from "./eventTopics.ts";

/** A refusal stands until an event can change it. Any other failure outlasted the retries of the HTTP client. */
export const retryFailed = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
  if (result._tag !== "Failure") return undefined;
  const { status } = problemOf(result.cause);
  return status === null || status >= 500 || status === 408 || status === 429
    ? "30 seconds"
    : undefined;
};

type Poll<A> = (value: A) => Duration.Input | undefined;

/** Polls a read that came in, and treats one that failed like every other. */
export const polls =
  <A>(poll: Poll<A>) =>
  (result: AsyncResult.AsyncResult<A, unknown>) =>
    result._tag === "Success" ? poll(result.value) : retryFailed(result);

export const live = {
  staleTime: "Infinity",
  refetchOnVisibility: false,
  refetchInterval: retryFailed,
} as const;

/** Reads again after any event on these topics. */
export const follows = (...topics: ReadonlyArray<Topic>) => ({
  ...live,
  reactivityKeys: () => [EVERYTHING, ...topics],
});

interface OfUnit {
  readonly params: { readonly unitId: Ids.UnitId };
}

/** Reads again after an event on these topics, unless it is about another server. */
export const followsUnit = (...topics: ReadonlyArray<Topic>) => ({
  ...live,
  reactivityKeys: ({ params: { unitId } }: OfUnit) => [
    EVERYTHING,
    ...topics.flatMap((topic) => [`${topic}:${unitId}`, `${topic}:*`]),
  ],
});
