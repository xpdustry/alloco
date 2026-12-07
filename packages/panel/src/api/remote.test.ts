import { describe, expect, it } from "vitest";

import { ProblemError } from "./problem.ts";
import { allOf, dataOf, failureOf, remoteOf, type RemoteData } from "./remote.ts";

type Units = { readonly units: ReadonlyArray<string> };

const query = (state: { readonly data?: Units; readonly error?: unknown }) => {
  const calls = { refetch: 0 };
  return {
    calls,
    result: {
      data: state.data,
      isError: state.error !== undefined,
      error: state.error ?? null,
      refetch: () => {
        calls.refetch += 1;
        return Promise.resolve();
      },
    },
  };
};

const units = (data: Units) => data.units;

describe("remote data", () => {
  it("tells loading, failed, empty and loaded apart", () => {
    expect(remoteOf(query({}).result, units).state).toBe("loading");
    expect(remoteOf(query({ error: new Error("503") }).result, units).state).toBe("failed");
    expect(remoteOf(query({ data: { units: [] } }).result, units)).toEqual({
      state: "empty",
      data: [],
    });
    expect(remoteOf(query({ data: { units: ["a"] } }).result, units)).toEqual({
      state: "loaded",
      data: ["a"],
    });
  });

  it("never reads a failure as empty, and offers to read again", () => {
    const failed = query({ error: new Error("503") });
    const read = remoteOf(failed.result, units);
    expect(dataOf(read)).toBeUndefined();
    if (read.state === "failed") read.retry();
    expect(failed.calls.refetch).toBe(1);
  });

  it("keeps cached data through a failed refresh", () => {
    const read = remoteOf(query({ data: { units: ["a"] }, error: new Error("503") }).result, units);
    expect(read).toEqual({ state: "loaded", data: ["a"] });
  });

  it("drops cached data once a refresh says it is gone", () => {
    const gone = new ProblemError(undefined, 404);
    const read = remoteOf(query({ data: { units: ["a"] }, error: gone }).result, units);
    expect(read.state).toBe("failed");
  });

  it("tells when an answer is empty by the screen's own measure", () => {
    const read = remoteOf(query({ data: { units: ["stopped"] } }).result, units, (list) =>
      list.every((each) => each === "stopped"),
    );
    expect(read.state).toBe("empty");
  });

  it("combines reads: a failure wins, then loading, and retries every one that failed", () => {
    const first = query({ error: new Error("a") });
    const second = query({ error: new Error("b") });
    const reads: ReadonlyArray<RemoteData<ReadonlyArray<string>>> = [
      remoteOf(query({ data: { units: ["a"] } }).result, units),
      remoteOf(first.result, units),
      remoteOf(second.result, units),
    ];
    const failure = failureOf(reads);
    expect(failure?.error).toEqual(new Error("a"));
    failure?.retry();
    expect([first.calls.refetch, second.calls.refetch]).toEqual([1, 1]);
    expect(allOf(reads).state).toBe("failed");
    expect(allOf([reads[0] ?? { state: "loading" }, { state: "loading" }]).state).toBe("loading");
    expect(allOf([{ state: "empty", data: [] }]).state).toBe("empty");
  });
});
