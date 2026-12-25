import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, type Answer, CURSOR, node, operationAt, UNIT, unitJson } from "./TestApi.ts";

const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
const WORLD = "vol_01m83gn9e8ef7bz15dxksj99sv";

const mounted = {
  ...unitJson(4),
  config: {
    process: null,
    pinnedRecipeRevisionId: null,
    mounts: [
      { volumeId: WORLD, volumeName: "world", target: "/data", readOnly: false },
      { volumeId: WORLD, volumeName: "world", target: "/backup", readOnly: true },
    ],
    pendingRestart: false,
    pendingRestartReasons: [],
    restartNotes: [],
  },
};

/** A node that deletes at once: the operation a delete starts is done when first read. */
const deleting = (unitRead: Answer) =>
  node(({ method, path }) => {
    if (method !== "GET") return { status: 202, json: { operationId: OPERATION } };
    return path.startsWith("/v1/operations/") ? operationAt(OPERATION, "done") : unitRead;
  });

const server = deleting({ status: 200, json: { cursor: CURSOR, unit: mounted } });

describe("cli/api unit delete", () => {
  it.effect("names the volumes it kept, once each, in text only", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["unit", "delete", UNIT], server);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.out.slice(1), [
        `mounted volumes: world (${WORLD}). After deletion, use alloco volume delete VOLUME to remove a remaining volume`,
      ]);
    }),
  );

  it.effect("reads nothing first under --json", () =>
    Effect.gen(function* () {
      const fake = deleting({ status: 200, json: { cursor: CURSOR, unit: mounted } });
      const json = yield* alloco(["unit", "delete", UNIT, "--json"], fake);
      assert.strictEqual(json.code, EXIT.ok);
      assert.deepStrictEqual(
        fake.sent.map((one) => `${one.method} ${one.path}`),
        [`DELETE /v1/units/${UNIT}`, `GET /v1/operations/${OPERATION}`],
      );
    }),
  );

  it.effect("waits once for a node that cannot be reached", () =>
    Effect.gen(function* () {
      const down = node(() => ({ status: 0, json: null }));
      const ran = yield* alloco(["unit", "delete", UNIT], down);
      assert.strictEqual(ran.code, EXIT.failed);
      assert.lengthOf(down.sent, 1);
      assert.include(ran.err.join("\n"), "cannot reach node");
      const denied = deleting({ status: 403, json: { title: "Forbidden", status: 403 } });
      const blind = yield* alloco(["unit", "delete", UNIT], denied);
      assert.strictEqual(blind.code, EXIT.ok, "a caller who may not read it still deletes it");
      const nowhere = yield* alloco(["unit", "delete", UNIT, "--server", "not-a-url"], denied);
      const said = nowhere.err.filter((line) => line.includes("--server"));
      assert.lengthOf(said, 1, nowhere.err.join("\n"));
    }),
  );
});
