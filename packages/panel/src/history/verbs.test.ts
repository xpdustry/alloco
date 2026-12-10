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

describe("History lines about pinned cores", () => {
  it("name the server between the verb and the cores", () => {
    const pinned = readVerb("unit.pins.changed", { from: null, to: "0-1,8-9" });
    expect([pinned.before, pinned.after, pinned.note]).toEqual([
      "Pinned",
      "to cores 0-1,8-9",
      "Ran on any core",
    ]);
    const unpinned = readVerb("unit.pins.changed", { from: "0-1", to: null });
    expect([unpinned.before, unpinned.after, unpinned.note]).toEqual([
      "Unpinned",
      "from its cores",
      "Was pinned to cores 0-1",
    ]);
    const released = readVerb("unit.pins.changed", { from: "2-3", to: "0-1", released: true });
    expect(released.note).toBe(
      "Was pinned to cores 2-3, which the node lost; stays stopped until started",
    );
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
