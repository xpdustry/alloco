import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { contextOf, splitAnnotations } from "./logFields.ts";

/** As the API hands it over: annotations are whatever JSON the line held. */
const entry = (annotations: Record<string, unknown>): Schemas["SystemLogEntry"] => ({
  timestamp: "2026-12-14T23:31:12.553Z",
  level: "INFO",
  message: "unit.reconcile",
  annotations: JSON.parse(JSON.stringify(annotations)),
  cause: null,
  raw: "{}",
});

describe("splitAnnotations", () => {
  it("keeps values and names the unset fields once", () => {
    const split = splitAnnotations(
      entry({ requestId: "r1", unitId: "unt_1", rule: null, running: false, cause: null }),
    );
    expect(split.set).toEqual([
      ["unitId", "unt_1"],
      ["running", "false"],
      ["requestId", "r1"],
    ]);
    expect(split.unset).toEqual(["rule", "cause"]);
  });
});

describe("contextOf", () => {
  it("shows only what the raw line adds, such as trace correlation", () => {
    const raw = JSON.stringify({
      message: "unit.reconcile",
      level: "INFO",
      timestamp: "2026-12-14T23:31:12.553Z",
      annotations: { unitId: "unt_1" },
      spans: {},
      fiberId: "#42",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
    });
    expect(contextOf(raw)).toEqual([
      ["fiberId", "#42"],
      ["traceId", "4bf92f3577b34da6a3ce929d0e0e4736"],
      ["spanId", "00f067aa0ba902b7"],
    ]);
  });

  it("says nothing for a line that is not a JSON object", () => {
    expect(contextOf("plain text")).toEqual([]);
    expect(contextOf("[1,2]")).toEqual([]);
  });
});
