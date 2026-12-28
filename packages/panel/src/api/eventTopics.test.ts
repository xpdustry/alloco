import { Events, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { keysOf } from "./eventTopics.ts";

const at = DateTime.makeUnsafe("2026-12-01T12:00:00Z");
const unitId = Ids.UnitId.make("unt_3rjwbb");

const event = <const E extends object>(rest: E) => ({
  id: "boot:2",
  at,
  scope: `unit:${unitId}`,
  revision: null,
  ...rest,
});

describe("keysOf", () => {
  it("names the server that an event is about, or every server", () => {
    const portId = Ids.PortId.make("prt_3rjwbb");
    assert.deepStrictEqual(
      keysOf(event({ type: "resource.deleted", resourceId: portId, data: {} })),
      ["port", `port:${unitId}`],
    );
    assert.deepStrictEqual(
      keysOf(event({ type: "backup.changed", resourceId: null, data: backup })),
      ["backup", `backup:${unitId}`],
    );
  });

  it("tells a saved server from one that only started or stopped", () => {
    const changed = event({ type: "resource.changed", resourceId: unitId, data: { kind: "unit" } });
    assert.deepStrictEqual(keysOf(changed), ["unit", `unit:${unitId}`]);
    assert.deepStrictEqual(keysOf({ ...changed, revision: 2 }), [
      "unit",
      `unit:${unitId}`,
      "unit_settings",
      `unit_settings:${unitId}`,
    ]);
  });

  it("concerns every server when it names none", () => {
    const changed = event({
      type: "resource.changed",
      resourceId: null,
      data: { kind: "variables" },
    });
    assert.deepStrictEqual(keysOf({ ...changed, scope: "project:prj_3rjwbb" }), [
      "variables",
      "variables:*",
    ]);
  });

  it("has a topic for every kind of resource and every kind of id", () => {
    for (const kind of Events.ResourceKind.literals)
      assert.strictEqual(
        keysOf(event({ type: "resource.changed", resourceId: null, data: { kind } }))[0],
        kind,
      );
    for (const prefix of Ids.prefixes)
      assert.notStrictEqual(
        keysOf(event({ type: "resource.deleted", resourceId: `${prefix}_x`, data: {} }))[0],
        "everything",
      );
  });
});

const backup = { state: "done", sizeBytes: 1 } as const;
