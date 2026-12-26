import { Events, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { changeOf } from "./changes.ts";

const at = DateTime.makeUnsafe("2026-12-01T12:00:00Z");
const unitId = Ids.UnitId.make("unt_3rjwbb");

const event = <const E extends object>(rest: E) => ({
  id: "boot:2",
  at,
  scope: `unit:${unitId}`,
  revision: null,
  ...rest,
});

describe("changeOf", () => {
  it("names the resource and the unit it belongs to", () => {
    const portId = Ids.PortId.make("prt_3rjwbb");
    assert.deepStrictEqual(
      changeOf(event({ type: "resource.deleted", resourceId: portId, data: {} })),
      { topic: "port", ids: [portId, unitId], resource: portId },
    );
    assert.deepStrictEqual(
      changeOf(event({ type: "backup.changed", resourceId: null, data: backup })),
      { topic: "backup", ids: [unitId], resource: null },
    );
  });

  it("has a topic for every kind of resource and every kind of id", () => {
    for (const kind of Events.ResourceKind.literals)
      assert.strictEqual(
        changeOf(event({ type: "resource.changed", resourceId: null, data: { kind } })).topic,
        kind,
      );
    for (const prefix of Ids.prefixes)
      assert.notStrictEqual(
        changeOf(event({ type: "resource.deleted", resourceId: `${prefix}_x`, data: {} })).topic,
        "everything",
      );
  });
});

const backup = { state: "done", sizeBytes: 1 } as const;
