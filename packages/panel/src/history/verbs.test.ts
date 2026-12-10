import { describe, expect, it } from "vitest";

import { readVerb, runSearchOf } from "./verbs.ts";

describe("History lines about projects", () => {
  it("read as what happened to the project", () => {
    expect(readVerb("project.created", { name: "survival" }).before).toBe(
      "Created project survival",
    );
    const renamed = readVerb("project.renamed", { from: "survival", to: "arena" });
    expect([renamed.before, renamed.note]).toEqual([
      "Renamed the project to arena",
      "Was survival",
    ]);
    const deleted = readVerb("project.deleted", { name: "arena" });
    expect([deleted.before, deleted.glyph]).toEqual(["Deleted project arena", "delete"]);
  });
});

describe("History lines about redeploys", () => {
  it("say whether the digest moved, by its short hash, even behind a registry port", () => {
    const moved = readVerb("unit.redeploy", {
      image: "registry.example:5000/web:1",
      from: `registry.example:5000/web@sha256:${"a".repeat(64)}`,
      to: `registry.example:5000/web@sha256:${"b".repeat(64)}`,
      changed: true,
    });
    expect([moved.after, moved.note]).toEqual([
      "on a new image digest",
      `${"a".repeat(12)} → ${"b".repeat(12)}`,
    ]);
    const forced = readVerb("unit.redeploy", {
      from: `ghcr.io/web@sha256:${"c".repeat(64)}`,
      to: `ghcr.io/web@sha256:${"c".repeat(64)}`,
      changed: false,
    });
    expect([forced.after, forced.note]).toEqual(["on the same image digest", "c".repeat(12)]);
  });
});

describe("the Console link of a History line", () => {
  const at = "2026-12-01T10:05:00.000Z";

  it("names the run the line is about", () => {
    expect(runSearchOf({ verb: "unit.exited.unknown", detail: { runId: "run_1" }, at })).toBe(
      "?run=run_1",
    );
  });

  it("names the moment a server halted, to find the run that crashed by then", () => {
    expect(runSearchOf({ verb: "unit.halted", detail: {}, at })).toBe(
      `?crashed=${encodeURIComponent(at)}`,
    );
  });

  it("adds nothing to any other line", () => {
    expect(runSearchOf({ verb: "unit.started", detail: {}, at })).toBe("");
  });
});

describe("a start that stopped waiting for its dependencies", () => {
  it("counts the dependencies that were late", () => {
    expect(readVerb("unit.start.waitTimedOut", { dependencies: 1 }).after).toBe(
      "without a dependency that was not ready in time",
    );
    expect(readVerb("unit.start.waitTimedOut", { dependencies: 3 }).after).toBe(
      "without 3 dependencies that were not ready in time",
    );
  });

  it("reads older lines by how long they waited", () => {
    expect(readVerb("unit.start.waitTimedOut", { waitedMs: 300_000 }).after).toBe(
      "after dependency wait timed out (5 min)",
    );
  });
});
