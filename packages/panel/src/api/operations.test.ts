import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "./client.ts";
import { followed } from "./operations.ts";
import { ProblemError } from "./problem.ts";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const OPERATION = "op_1";

const operation = (
  state: Schemas["Operation"]["state"],
  extra: Partial<Pick<Schemas["Operation"], "error" | "problem">> = {},
): Schemas["Operation"] => ({
  id: OPERATION,
  kind: "files.extract",
  actor: "system",
  requestId: null,
  state,
  scope: "unit:unt_1",
  error: extra.error ?? null,
  problem: extra.problem ?? null,
  steps: [],
  outputCursor: null,
  createdAt: "2026-12-06T12:00:00Z",
  finishedAt: state === "running" || state === "needs_attention" ? null : "2026-12-06T12:00:01Z",
});

type Answer = Schemas["Operation"] | number | "offline";

/**
 * The node answering each read of the operation with the next of `answers`, then the last: an
 * operation, a bare status, or no answer at all.
 */
const node = (answers: ReadonlyArray<Answer>) => {
  const reads: Array<string> = [];
  vi.stubGlobal("fetch", (request: Request) => {
    reads.push(new URL(request.url).pathname);
    const at = answers[Math.min(reads.length, answers.length) - 1];
    if (at === "offline") return Promise.reject(new TypeError("Failed to fetch"));
    if (typeof at === "number") return Promise.resolve(new Response("bad gateway", { status: at }));
    return Promise.resolve(json(200, { cursor: "c1", operation: at }));
  });
  return reads;
};

const accepted = Promise.resolve({ operationId: OPERATION });

describe("following an accepted change", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("resolves only once its operation is done", async () => {
    const reads = node([operation("running"), operation("running"), operation("done")]);
    await expect(followed(accepted)).resolves.toEqual({ operationId: OPERATION });
    expect(reads).toEqual(Array.from({ length: 3 }, () => `/v1/operations/${OPERATION}`));
  });

  it("throws the problem a refused operation recorded, as the request would have", async () => {
    const problem = {
      type: "https://alloco.dev/problems/conflict" as const,
      title: "Request conflicts with the current state" as const,
      code: "already_exists" as const,
      detail: "2 entries already exist",
      entries: 2,
    };
    node([operation("failed", { problem })]);
    const error: unknown = await followed(accepted).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ProblemError);
    expect(error).toMatchObject({ status: 409, code: "already_exists", problem: { entries: 2 } });
  });

  it("throws the operation's error when it failed without a problem, or needs attention", async () => {
    node([operation("failed", { error: "the helper container exited 137" })]);
    await expect(followed(accepted)).rejects.toThrow("the helper container exited 137");
    node([operation("needs_attention")]);
    await expect(followed(accepted)).rejects.toThrow("The operation ended needs attention.");
  });

  it("keeps following through a node restart and a network switch", async () => {
    const reads = node([operation("running"), 502, "offline", 503, operation("done")]);
    await expect(followed(accepted)).resolves.toEqual({ operationId: OPERATION });
    expect(reads).toHaveLength(5);
  });

  it("gives up on a node gone for over a minute, and at once on a refused read", async () => {
    vi.useFakeTimers();
    node([operation("running"), 504]);
    const gone = followed(accepted).catch((thrown: unknown) => thrown);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await gone).toMatchObject({ status: 504 });
    vi.useRealTimers();
    const reads = node([operation("running"), 404]);
    await expect(followed(accepted)).rejects.toMatchObject({ status: 404 });
    expect(reads).toHaveLength(2);
  });

  it("answers a change waiting on approval as it is, reading nothing", async () => {
    const reads = node([]);
    const pending = { status: "approval_required" as const, requestId: "req_1" };
    await expect(followed(Promise.resolve(pending))).resolves.toEqual(pending);
    expect(reads).toEqual([]);
  });
});
