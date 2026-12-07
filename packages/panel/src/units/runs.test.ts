import { describe, expect, it } from "vitest";

import { outOfMemory } from "./runs.ts";

const ended = (cause: "oom" | "crash" | "planned_stop") => ({
  exitedAt: "2026-12-01T10:00:00Z",
  cause,
});
const up = { exitedAt: null, cause: null };

describe("a server out of memory", () => {
  it("is down since its last run ran out, or keeps running out, but not one old slip", () => {
    expect(outOfMemory([ended("oom"), ended("crash")])).toBe(true);
    expect(outOfMemory([up, ended("oom"), ended("oom")])).toBe(true);
    expect(outOfMemory([up, ended("oom"), ended("planned_stop")])).toBe(false);
    expect(outOfMemory([ended("crash"), ended("oom")])).toBe(false);
    expect(outOfMemory([])).toBe(false);
  });
});
