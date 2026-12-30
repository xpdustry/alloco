import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import type { Places } from "../operations/placeChoices.ts";
import { AT, operationWith } from "../operations/TestOperations.ts";
import {
  alertFault,
  urgentKeyOf,
  operationFault,
  ordered,
  startedWithout,
} from "./faultSummary.ts";
import { alertWith } from "./TestAlerts.ts";

const places: Places = {
  node: false,
  organisationsAnswered: true,
  known: [
    {
      place: "project:prj_3rjwbb",
      kind: "Project",
      id: "prj_3rjwbb",
      name: "mindustry-hub",
      project: "prj_3rjwbb",
      org: "org_3rjwbb",
    },
    {
      place: "unit:unt_3rjwbb",
      kind: "Server",
      id: "unt_3rjwbb",
      name: "hub-eu-1",
      project: "prj_3rjwbb",
      org: "org_3rjwbb",
    },
  ],
};

describe("a fault", () => {
  it("names the server as it is called now, under its project", () => {
    const { subject, what, place, group } = alertFault(alertWith(), places);
    assert.deepStrictEqual(
      [subject, what, place, group],
      ["hub-eu-1", "keeps crashing", "mindustry-hub", "halted"],
    );
  });

  it("names a failed backup after its volume and a certificate after its hostname", () => {
    const backup = alertFault(
      alertWith({
        kind: "backup_failed",
        scope: "project:prj_3rjwbb",
        subject: "volume:vol_3rjwbb",
        detail: { volume: "world" },
      }),
      places,
    );
    const certificate = alertFault(
      alertWith({ kind: "certificate_failed", subject: "domain:auth.example.com", detail: {} }),
      places,
    );
    assert.deepStrictEqual([backup.subject, backup.place], ["world", "mindustry-hub"]);
    assert.deepStrictEqual(
      [certificate.subject, certificate.place],
      ["auth.example.com", "hub-eu-1"],
    );
  });

  it("counts the dependencies when the node does not name them", () => {
    const summary = "website started without keycloak: it was not ready in time.";
    assert.strictEqual(startedWithout({ summary, detail: { dependencies: 1 } }), "keycloak");
    assert.strictEqual(
      startedWithout({ summary: "", detail: { dependencies: 2 } }),
      "2 dependencies",
    );
  });
});

describe("the fault summary", () => {
  const halted = alertFault(alertWith(), places);
  const seenAlert = alertWith({
    id: Ids.AlertId.make("alr_4rjwbb"),
    kind: "dependency_ready_timeout",
    severity: "warning",
    acknowledgedAt: AT,
    lastRaisedAt: DateTime.add(AT, { hours: 1 }),
  });
  const seen = alertFault(seenAlert, places);
  const operation = operationWith({ state: "needs_attention" });
  const stuck = operationFault(operation, places);

  it("puts the most severe group first, whatever is newest", () => {
    assert.deepStrictEqual(
      ordered([seen, stuck, halted]).map(({ group }) => group),
      ["halted", "failed", "timeout"],
    );
  });

  it("pings only for unacknowledged critical notifications and stuck operations", () => {
    assert.strictEqual(
      urgentKeyOf({
        alerts: [
          alertWith(),
          { ...seenAlert, severity: "critical" },
          alertWith({ severity: "warning" }),
        ],
        operations: [operation],
      }),
      [halted.key, stuck.key].toSorted().join(","),
    );
  });
});
