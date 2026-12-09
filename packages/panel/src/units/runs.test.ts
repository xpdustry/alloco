import { describe, expect, it } from "vitest";

import { linkedRunOf, outOfMemory } from "./runs.ts";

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

describe("the run a Console link opens", () => {
  const run = (
    id: string,
    cause: "oom" | "crash" | "planned_stop",
    exitedAt: string,
    hasLogs = true,
  ) => ({ id, cause, exitedAt, hasLogs });
  const runs = [
    run("later", "crash", "2026-12-01T12:00:00.000Z"),
    run("stopped", "planned_stop", "2026-12-01T11:00:00.000Z"),
    run("crashed", "oom", "2026-12-01T10:00:00.000Z"),
    run("silent", "crash", "2026-12-01T09:00:00.000Z", false),
  ];

  it("is the run it names, if that run still has logs", () => {
    expect(linkedRunOf(runs, { run: "stopped", crashed: null })?.id).toBe("stopped");
    expect(linkedRunOf(runs, { run: "silent", crashed: null })).toBeUndefined();
    expect(linkedRunOf(runs, { run: "gone", crashed: null })).toBeUndefined();
  });

  it("is the newest crash that ended by the moment it names, give or take the filing", () => {
    const filed = (at: string) => linkedRunOf(runs, { run: null, crashed: at })?.id;
    expect(filed("2026-12-01T10:00:02.000Z")).toBe("crashed");
    expect(filed("2026-12-01T09:59:58.000Z")).toBe("crashed");
    expect(filed("2026-12-01T12:30:00.000Z")).toBe("later");
    expect(filed("2026-12-01T08:00:00.000Z")).toBeUndefined();
    expect(filed("not a time")).toBe("later");
  });

  it("is none without a link", () => {
    expect(linkedRunOf(runs, { run: null, crashed: null })).toBeUndefined();
  });
});
