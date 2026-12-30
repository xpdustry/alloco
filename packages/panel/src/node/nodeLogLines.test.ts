import type { System } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  annotationsOf,
  contextOf,
  levelsAfterClick,
  LOG_LEVELS,
  logDaysOf,
  markedText,
  requestOf,
} from "./nodeLogLines.ts";

const entry = (changes: Partial<System.SystemLogEntry> = {}): System.SystemLogEntry => ({
  timestamp: "2026-12-14T12:00:00.000Z",
  level: "INFO",
  message: "unit.reconcile",
  annotations: null,
  cause: null,
  raw: "{}",
  ...changes,
});

describe("log levels", () => {
  const click = (options: Partial<Parameters<typeof levelsAfterClick>[0]>) =>
    levelsAfterClick({
      levels: LOG_LEVELS,
      before: LOG_LEVELS,
      level: "WARN",
      clickCount: 1,
      available: LOG_LEVELS,
      ...options,
    });

  it("hides a level on a click and shows only that level on a double-click", () => {
    const once = click({});
    expect(once).toEqual(["DEBUG", "INFO", "ERROR"]);
    expect(click({ levels: once, clickCount: 2 })).toEqual(["WARN"]);
    expect(click({ levels: ["WARN"], before: ["WARN"], clickCount: 2 })).toEqual(LOG_LEVELS);
  });

  it("shows every level again once the last one with lines is turned off", () => {
    expect(click({ levels: ["WARN"] })).toEqual(LOG_LEVELS);
    expect(click({ levels: ["DEBUG", "WARN"], available: ["INFO", "WARN"] })).toEqual(LOG_LEVELS);
  });
});

describe("log days", () => {
  const now = DateTime.makeUnsafe("2026-12-14T13:00:00Z");

  it("puts a heading above every day but a leading today", () => {
    const days = logDaysOf(
      [
        entry({ raw: "a" }),
        entry({ raw: "b", timestamp: null }),
        entry({ raw: "c", timestamp: "2026-12-13T12:00:00Z" }),
        entry({ raw: "d", timestamp: "2025-12-01T12:00:00Z" }),
      ],
      now,
    );
    expect(days.map(({ heading }) => heading?.label ?? null)).toEqual([
      null,
      "Yesterday",
      "1 Dec 2025",
    ]);
    expect(days[0]?.rows).toHaveLength(2);
  });

  it("gives lines that read the same their own keys", () => {
    const [day] = logDaysOf([entry(), entry()], now);
    expect(new Set(day?.rows.map(({ key }) => key)).size).toBe(2);
  });
});

describe("log fields", () => {
  it("leaves out empty annotations and puts the ids last", () => {
    const annotations = { requestId: "r1", unitId: "unt_1", rule: null, running: false };
    expect(annotationsOf(entry({ annotations }))).toEqual([
      ["unitId", "unt_1"],
      ["running", "false"],
      ["requestId", "r1"],
    ]);
  });

  it("adds only what the raw line has beyond the parsed fields", () => {
    const raw = `{"message":"unit.reconcile","level":"INFO","spans":{},"fiberId":"#42"}`;
    expect(contextOf(entry({ raw }))).toEqual([["fiberId", "#42"]]);
    expect(contextOf(entry({ raw: "plain text" }))).toEqual([]);
    expect(contextOf(entry({ raw: "[1,2]" }))).toEqual([]);
  });

  it("reads a request only from a line with a method and a path", () => {
    const annotations = { method: "GET", path: "/api/me", status: 200 };
    expect(requestOf(entry({ message: "http.request", annotations }))).toEqual({
      method: "GET",
      path: "/api/me",
      status: 200,
      durationMs: null,
    });
    expect(requestOf(entry({ message: "http.request" }))).toBeNull();
  });

  it("marks each match, whatever its case", () => {
    expect(markedText("GET /api/get", "get").filter(({ matches }) => matches)).toEqual([
      { at: 0, text: "GET", matches: true },
      { at: 9, text: "get", matches: true },
    ]);
  });
});
