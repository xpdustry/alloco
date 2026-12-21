import { describe, expect, it } from "vitest";

import { describeProblem, problemText, ProblemError } from "./problem.ts";

describe("ProblemError", () => {
  it("keeps the budget figures and formats them in the same units", () => {
    const error = new ProblemError(
      {
        type: "https://alloco.dev/problems/conflict",
        code: "budget_exceeded",
        detail: "over budget",
        capacity: [{ resource: "memory", requested: 2 ** 31, available: 2 ** 30, limit: 2 ** 32 }],
      },
      409,
    );
    expect(error.code).toBe("budget_exceeded");
    expect(error.detail).toBe("over budget");
    expect(error.capacity).toHaveLength(1);
    expect(describeProblem(error.problem).points).toEqual([
      "Memory: requires 2 GiB, with 1 GiB of 4 GiB available.",
    ]);
  });

  it("names the missing rights and keeps the link to extend the token", () => {
    const body = {
      type: "https://alloco.dev/problems/forbidden",
      missing: [
        { kind: "permission", permission: "power.control", scope: "unit:unt_01" },
        { kind: "membership", scope: "project:prj_01" },
        { kind: "permission", permission: "node.settings", scope: "node" },
        { kind: "person" },
      ],
      extendUrl: "/account/tokens/tok_01?add=node.settings",
    };
    const error = new ProblemError(body, 403);
    expect(error.missing).toEqual(body.missing);
    expect(error.problem).toMatchObject({ extendUrl: body.extendUrl });
    expect(describeProblem(error.problem).points).toEqual([
      "Missing “Start, stop, restart and resolve alerts” on server unt_01, membership in project prj_01, “Manage node settings, alerts, updates and backups” on the node and a person signed in, not a token.",
    ]);
  });

  it("rounds a sign-in delay up to whole minutes", () => {
    const error = new ProblemError(
      { type: "https://alloco.dev/problems/too-many-requests", retryAfterSeconds: 90 },
      429,
    );
    expect(describeProblem(error.problem).points).toEqual(["Wait 2 minutes before trying again."]);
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
    expect(problemText(error)).toBe("This organisation only runs recipes.");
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
