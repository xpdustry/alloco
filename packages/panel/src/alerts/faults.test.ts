import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  alertFault,
  grouped,
  type Names,
  startedWithout,
  unseen,
  urgent,
  whatOf,
} from "./faults.ts";

const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";

const NAMES: Names = {
  units: new Map([[UNIT, { name: "hub-eu-1", project: PROJECT }]]),
  projects: new Map([[PROJECT, "mindustry-hub"]]),
};

const alert = (overrides: Partial<Schemas["Alert"]>): Schemas["Alert"] => ({
  id: "alr_01m83gn9e8ef7bz15dxksj99sv",
  kind: "crash_loop_halted",
  severity: "critical",
  scope: `unit:${UNIT}`,
  subject: `unit:${UNIT}`,
  summary: "hub-eu-1 keeps crashing: alloco stopped restarting it.",
  detail: { unit: "old-name", crashes: 3 },
  occurrences: 1,
  raisedAt: "2026-12-09T10:00:00.000Z",
  lastRaisedAt: "2026-12-09T10:00:00.000Z",
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  ...overrides,
});

describe("an alert as a row", () => {
  it("names the server as it is called now, under its project", () => {
    const fault = alertFault(alert({}), NAMES);
    expect([fault.subject, whatOf(fault), fault.place, fault.group]).toEqual([
      "hub-eu-1",
      "crash loop",
      "mindustry-hub",
      "halted",
    ]);
  });

  it("names a failed backup after its volume, under the project it is filed on", () => {
    const fault = alertFault(
      alert({
        kind: "backup_failed",
        scope: `project:${PROJECT}`,
        subject: "volume:vol_01m83gn9e8ef7bz15dxksj99sv",
        detail: { volume: "world", kind: "scheduled" },
      }),
      NAMES,
    );
    expect([fault.subject, whatOf(fault), fault.place, fault.group]).toEqual([
      "world",
      "backup failed",
      "mindustry-hub",
      "failed",
    ]);
  });

  it("names a failed certificate after its hostname", () => {
    const fault = alertFault(
      alert({ kind: "certificate_failed", subject: "domain:auth.example.com", detail: {} }),
      NAMES,
    );
    expect([fault.subject, fault.mono, whatOf(fault)]).toEqual([
      "auth.example.com",
      true,
      "certificate failed",
    ]);
  });
});

describe("who a soft timeout started without", () => {
  it("reads the names the node gave this reader", () => {
    const summary = "website started without keycloak: it was not ready in time.";
    expect(startedWithout({ summary, detail: { dependencies: 1 } })).toBe("keycloak");
  });

  it("counts them when the node names none", () => {
    expect(startedWithout({ summary: "", detail: { dependencies: 2 } })).toBe("2 dependencies");
    expect(startedWithout({ summary: "", detail: {} })).toBe("a dependency");
  });
});

describe("the list", () => {
  const HALT = alert({ id: "alr_1" });
  const crash = alertFault(HALT, NAMES);
  const timeout = alertFault(
    alert({
      id: "alr_2",
      kind: "dependency_ready_timeout",
      acknowledgedAt: "2026-12-09T10:05:00.000Z",
      lastRaisedAt: "2026-12-09T11:00:00.000Z",
    }),
    NAMES,
  );
  const backup = alertFault(alert({ id: "alr_3", kind: "backup_failed" }), NAMES);

  it("puts the most severe group first, whatever is newest", () => {
    expect(grouped([timeout, backup, crash]).map(({ group }) => group)).toEqual([
      "halted",
      "failed",
      "timeout",
    ]);
  });

  it("counts only what nobody has acknowledged", () => {
    expect(unseen([crash, timeout, backup])).toBe(2);
  });

  it("is urgent while a halted server is unacknowledged", () => {
    expect(urgent([crash, backup])).toBe(true);
    expect(
      urgent([{ ...crash, alert: { ...HALT, acknowledgedAt: "2026-12-09T10:05:00.000Z" } }]),
    ).toBe(false);
    expect(urgent([timeout, backup])).toBe(false);
  });
});
