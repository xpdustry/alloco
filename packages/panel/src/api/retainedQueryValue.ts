import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { problemOf } from "../ui/problem.ts";

const REFUSED: ReadonlySet<number | null> = new Set([401, 403, 404]);
const discarded = new WeakSet<object>();

export const retainedQueryValue = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null => {
  const value = Option.getOrNull(AsyncResult.value(result));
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
