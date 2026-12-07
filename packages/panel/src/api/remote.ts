/** Four-state read model (loading, failed, empty, loaded). Failed refreshes preserve cached data except on 404. */
import { isNotFound } from "./problem.ts";

export interface Failure {
  readonly error: unknown;
  readonly retry: () => void;
}

export type RemoteData<T> =
  | { readonly state: "loading" }
  | ({ readonly state: "failed" } & Failure)
  | { readonly state: "empty"; readonly data: T }
  | { readonly state: "loaded"; readonly data: T };

export interface QueryResult<T> {
  readonly data: T | undefined;
  readonly isError: boolean;
  readonly error: unknown;
  readonly refetch: () => Promise<unknown>;
}

const nothing = (data: unknown) =>
  Array.isArray(data)
    ? data.length === 0
    : data instanceof Map || data instanceof Set
      ? data.size === 0
      : false;

export const remoteOf = <T, A>(
  result: QueryResult<T>,
  pick: (data: T) => A,
  empty: (data: A) => boolean = nothing,
): RemoteData<A> => {
  if (result.data !== undefined && !(result.isError && isNotFound(result.error))) {
    const data = pick(result.data);
    return { state: empty(data) ? "empty" : "loaded", data };
  }
  if (result.isError) {
    return { state: "failed", error: result.error, retry: () => void result.refetch() };
  }
  return { state: "loading" };
};

export const answered = <T>(
  read: RemoteData<T>,
): read is Extract<RemoteData<T>, { readonly data: T }> =>
  read.state === "loaded" || read.state === "empty";

export const dataOf = <T>(read: RemoteData<T>): T | undefined =>
  answered(read) ? read.data : undefined;

export const failureOf = (reads: ReadonlyArray<RemoteData<unknown>>): Failure | null => {
  const failed = reads.flatMap((read) => (read.state === "failed" ? [read] : []));
  const [first] = failed;
  if (first === undefined) return null;
  return {
    error: first.error,
    retry: () => {
      for (const read of failed) read.retry();
    },
  };
};

export const allOf = <A>(reads: ReadonlyArray<RemoteData<A>>): RemoteData<ReadonlyArray<A>> => {
  const failure = failureOf(reads);
  if (failure !== null) return { state: "failed", ...failure };
  const data = reads.map(dataOf);
  if (data.some((each) => each === undefined)) return { state: "loading" };
  const answered = data.filter((each) => each !== undefined);
  return {
    state: reads.every((read) => read.state === "empty") ? "empty" : "loaded",
    data: answered,
  };
};
