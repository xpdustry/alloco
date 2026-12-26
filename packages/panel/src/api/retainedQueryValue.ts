import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { problemOf } from "../ui/problem.ts";

const REFUSED: ReadonlySet<number | null> = new Set([401, 403, 404]);
const discarded = new WeakSet<object>();
const forgotten = new WeakSet<object>();

/** Never shows a value again. A read that would have found it deleted stops with its last watcher. */
export const forgetQueryValue = <A, E>(result: AsyncResult.AsyncResult<A, E>): void => {
  const value = Option.getOrNull(AsyncResult.value(result));
  if (typeof value === "object" && value !== null) forgotten.add(value);
};

export const retainedQueryValue = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null => {
  const value = Option.getOrNull(AsyncResult.value(result));
  if (typeof value === "object" && value !== null && forgotten.has(value)) return null;
  if (AsyncResult.isSuccess(result)) {
    if (typeof value === "object" && value !== null) discarded.delete(value);
    return value;
  }
  if (AsyncResult.isFailure(result) && REFUSED.has(problemOf(result.cause).status)) {
    if (typeof value === "object" && value !== null) discarded.add(value);
    return null;
  }
  if (typeof value === "object" && value !== null && discarded.has(value)) return null;
  return value;
};
