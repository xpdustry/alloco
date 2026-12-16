import { describe, expect, it } from "vitest";

import { ProblemError } from "./problem.ts";
import { whileFailing } from "./queryClient.ts";

const failing = (error: Error, errorUpdateCount: number) => ({
  state: { status: "error" as const, error, errorUpdateCount },
});

describe("whileFailing", () => {
  it("reads a shell query again with backoff while the node cannot answer", () => {
    const down = new ProblemError(undefined, 503);
    expect([1, 2, 3, 4, 9].map((count) => whileFailing(failing(down, count)))).toEqual([
      2000, 5000, 10_000, 30_000, 30_000,
    ]);
    expect(whileFailing(failing(new TypeError("Failed to fetch"), 1))).toBe(2000);
  });

  it("stops once it reads, and never asks again after a refusal", () => {
    expect(whileFailing({ state: { status: "success", error: null, errorUpdateCount: 3 } })).toBe(
      false,
    );
    expect(whileFailing(failing(new ProblemError(undefined, 403), 1))).toBe(false);
  });
});
