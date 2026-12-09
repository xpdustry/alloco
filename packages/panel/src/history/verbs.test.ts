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
