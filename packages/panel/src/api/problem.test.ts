import { describe, expect, it } from "vitest";

import { describeProblem, problemText, ProblemError, type WireProblem } from "./problem.ts";

type Sample<T extends WireProblem["type"]> = {
  readonly body: Extract<WireProblem, { readonly type: T }>;
  readonly status: number;
  readonly title: string;
  readonly points?: ReadonlyArray<string>;
};

/** One body per wire problem type: a type the contract adds fails to compile until it has one. */
const SAMPLES: { readonly [T in WireProblem["type"]]: Sample<T> } = {
  "about:blank": {
    body: { type: "about:blank", status: 400, title: "Bad Request", detail: "Missing field" },
    status: 400,
    title: "Bad Request",
  },
  "https://alloco.dev/problems/validation": {
    body: {
      type: "https://alloco.dev/problems/validation",
      code: "invalid_limits",
      detail: "memory below 64 MiB",
    },
    status: 422,
    title: "Resource limits are out of range.",
  },
  "https://alloco.dev/problems/busy": {
    body: { type: "https://alloco.dev/problems/busy", locks: ["unit:unt_01"] },
    status: 409,
    title: "Another operation is in progress. Try again once it finishes.",
  },
  "https://alloco.dev/problems/conflict": {
    body: {
      type: "https://alloco.dev/problems/conflict",
      code: "budget_exceeded",
      detail: "over budget",
      capacity: [{ resource: "memory", requested: 2 ** 31, available: 2 ** 30, limit: 2 ** 32 }],
    },
    status: 409,
    title: "Exceeds the organisation's available resource budget.",
    points: ["Memory: requires 2 GiB, with 1 GiB of 4 GiB available."],
  },
  "https://alloco.dev/problems/not-found": {
    body: { type: "https://alloco.dev/problems/not-found", id: "unt_01" },
    status: 404,
    title: "This resource was not found, or you don't have access to it.",
  },
  "https://alloco.dev/problems/forbidden": {
    body: {
      type: "https://alloco.dev/problems/forbidden",
      missing: [
        { kind: "level", category: "power", level: "write", scope: "unit:unt_01" },
        { kind: "membership", scope: "project:prj_01" },
        { kind: "level", category: "node", level: "full", scope: "node" },
        { kind: "person" },
      ],
      extendUrl: "/account/tokens/tok_01?add=node:full",
    },
    status: 403,
    title: "You don't have permission to perform this action.",
    points: [
      "Missing Power write on server unt_01, membership in project prj_01, Node full on the node and a person signed in, not a token.",
    ],
  },
  "https://alloco.dev/problems/unauthenticated": {
    body: { type: "https://alloco.dev/problems/unauthenticated" },
    status: 401,
    title: "Your session has expired. Please sign in again.",
  },
  "https://alloco.dev/problems/unavailable": {
    body: { type: "https://alloco.dev/problems/unavailable", service: "backup_store" },
    status: 503,
    title: "The backup store is unavailable.",
    points: ["Try again in a moment."],
  },
  "https://alloco.dev/problems/engine-offline": {
    body: { type: "https://alloco.dev/problems/engine-offline" },
    status: 503,
    title: "The container engine is offline.",
    points: ["alloco will reconnect automatically."],
  },
  "https://alloco.dev/problems/payload-too-large": {
    body: {
      type: "https://alloco.dev/problems/payload-too-large",
      detail: "too large",
      limitBytes: 1024,
    },
    status: 413,
    title: "The file is too large.",
    points: [],
  },
  "https://alloco.dev/problems/range-not-satisfiable": {
    body: { type: "https://alloco.dev/problems/range-not-satisfiable" },
    status: 416,
    title: "The file changed while it was played.",
    points: ["Reopen it to play it from the start."],
  },
  "https://alloco.dev/problems/not-ready": {
    body: {
      type: "https://alloco.dev/problems/not-ready",
      version: "0.0.0",
      buildId: "0.0.0",
      checks: [],
      observedAt: "2026-12-03T00:00:00.000Z",
    },
    status: 503,
    title: "alloco is not ready yet.",
    points: ["Check Node Health for details."],
  },
  "https://alloco.dev/problems/too-many-requests": {
    body: { type: "https://alloco.dev/problems/too-many-requests", retryAfterSeconds: 90 },
    status: 429,
    title: "Too many failed sign-in attempts.",
    points: ["Wait 2 minutes before trying again."],
  },
};

describe("ProblemError", () => {
  it.each(Object.values(SAMPLES))("reads $body.type as one plain sentence", (sample) => {
    const error = new ProblemError(sample.body, sample.status);
    expect(error.type).toBe(sample.body.type);
    expect(error.status).toBe(sample.status);
    expect(error.title).toBe(sample.title);
    expect(error.problem).toBe(sample.body);
    expect(describeProblem(error.problem).points).toEqual(sample.points ?? []);
    expect(problemText(error)).toBe(sample.title);
  });

  it("keeps the fields a screen acts on", () => {
    const conflict = new ProblemError(SAMPLES["https://alloco.dev/problems/conflict"].body, 409);
    expect(conflict.code).toBe("budget_exceeded");
    expect(conflict.detail).toBe("over budget");
    expect(conflict.capacity).toHaveLength(1);
    const forbidden = new ProblemError(SAMPLES["https://alloco.dev/problems/forbidden"].body, 403);
    expect(forbidden.missing).toHaveLength(4);
  });

  it("reads a refusal no right would lift as its own reason", () => {
    const error = new ProblemError(
      {
        type: "https://alloco.dev/problems/forbidden",
        detail: "This organisation only runs recipes.",
        missing: [],
      },
      403,
    );
    expect(error.title).toBe("This organisation only runs recipes.");
    // Nothing named and no reason: a refusal, never an empty point under it.
    const bare = new ProblemError(
      { type: "https://alloco.dev/problems/forbidden", missing: [] },
      403,
    );
    expect(describeProblem(bare.problem)).toMatchObject({
      title: "You don't have permission to perform this action.",
      points: [],
    });
  });

  it("says a volume cap is over, not the budget", () => {
    const error = new ProblemError(
      {
        type: "https://alloco.dev/problems/conflict",
        code: "disk_limit_exceeded",
        detail: "cap",
        capacity: [
          { resource: "cpu", volumeId: "vol_01", requested: 1500, available: 0, limit: 1000 },
        ],
      },
      409,
    );
    expect(describeProblem(error.problem).points).toEqual([
      "Volume vol_01 would use 1.5 CPU, exceeding its 1 CPU limit.",
    ]);
    const inodes = new ProblemError(
      {
        type: "https://alloco.dev/problems/conflict",
        code: "disk_limit_exceeded",
        detail: "entries",
        capacity: [
          { resource: "inodes", volumeId: "vol_01", requested: 5010, available: 1014, limit: 1024 },
        ],
      },
      409,
    );
    expect(describeProblem(inodes.problem).points).toEqual([
      "Volume vol_01 would use 5010 entries, exceeding its 1024 entries limit.",
    ]);
  });

  it("formats schema validation errors on about:blank bad requests", () => {
    const error = new ProblemError(
      {
        type: "about:blank",
        status: 400,
        title: "Bad Request",
        detail: "Request validation failed",
        errors: [
          {
            path: ["payload", "password"],
            message: "Expected a value with a length of at least 12",
          },
          { path: ["payload", "budget", "cpuMillis"], message: "Expected a positive number" },
          { path: [], message: "Missing body" },
        ],
      },
      400,
    );
    expect(describeProblem(error.problem).points).toEqual([
      "password: Expected a value with a length of at least 12",
      "budget.cpuMillis: Expected a positive number",
      "Missing body",
    ]);
  });

  it("reads an unknown problem type as a boundary refusal with its own title", () => {
    const error = new ProblemError(
      { type: "https://example.org/origin", title: "Origin refused", detail: "bad origin" },
      403,
    );
    expect(error.problem.type).toBe("boundary");
    expect(error.type).toBe("https://example.org/origin");
    expect(error.title).toBe("Origin refused");
    expect(error.detail).toBe("bad origin");
    expect(error.code).toBeNull();
    expect(error.missing).toEqual([]);
  });

  it("falls back to the status when the body says nothing", () => {
    const error = new ProblemError(undefined, 500);
    expect(error.type).toBe("about:blank");
    expect(error.title).toBe("Request failed (500).");
    expect(error.detail).toBeNull();
  });

  it.each([502, 503, 504])(
    "reads a proxy's HTML %i page as the node being unreachable",
    (status) => {
      const page = `<!DOCTYPE html>\n<html><head><title>${status} Bad Gateway</title></head><body><h1>${status}</h1></body></html>`;
      const error = new ProblemError(page, status);
      expect(error.title).toBe("The node is temporarily unreachable. Try again in a moment.");
      expect(error.detail).toBeNull();
    },
  );

  it("drops any HTML body as detail, whatever the status", () => {
    expect(new ProblemError("  <html><body>Oops</body></html>", 500).detail).toBeNull();
    expect(new ProblemError("<center>nginx</center>", 413).detail).toBeNull();
  });

  it("keeps a plain-text gateway answer as its detail", () => {
    const error = new ProblemError("upstream connect error", 503);
    expect(error.title).toBe("The node is temporarily unreachable. Try again in a moment.");
    expect(error.detail).toBe("upstream connect error");
  });

  it("keeps plain text that only mentions a tag", () => {
    expect(new ProblemError("Expected <name> to be set", 400).detail).toBe(
      "Expected <name> to be set",
    );
  });

  it("keeps a plain-text body as its detail", () => {
    const error = new ProblemError("Payload Too Large", 413);
    expect(error.title).toBe("Request failed (413).");
    expect(error.detail).toBe("Payload Too Large");
  });

  it("says the node is not answering when nothing came back", () => {
    expect(new ProblemError(undefined, 0).title).toBe("Unable to reach the node.");
  });
});

describe("problemText", () => {
  it("reads errors, strings and anything else", () => {
    expect(problemText(new Error("Boom"))).toBe("Boom");
    expect(problemText("The step timed out")).toBe("The step timed out");
    expect(problemText("")).toBe("Something went wrong.");
    expect(problemText(42)).toBe("Something went wrong.");
  });
});
