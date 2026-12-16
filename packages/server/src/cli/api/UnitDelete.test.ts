import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./Exit.ts";
import { alloco, CURSOR, node, UNIT, unitJson } from "./TestNode.ts";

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

const server = node(({ method }) =>
  method === "GET"
    ? { status: 200, json: { cursor: CURSOR, unit: mounted } }
    : { status: 202, json: { operationId: OPERATION } },
);

describe("cli/api unit delete", () => {
  it.effect("names the volumes it kept, once each, in text only", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["unit", "delete", UNIT], server);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.out.slice(1), [
        `volumes that stay: world (${WORLD}); once the server is gone, alloco volume delete VOLUME deletes one`,
      ]);
    }),
  );

  it.effect("reads nothing first under --json", () =>
    Effect.gen(function* () {
      const fake = node(({ method }) =>
        method === "GET"
          ? { status: 200, json: { cursor: CURSOR, unit: mounted } }
          : { status: 202, json: { operationId: OPERATION } },
      );
      const json = yield* alloco(["unit", "delete", UNIT, "--json"], fake);
      assert.strictEqual(json.code, EXIT.ok);
      assert.deepStrictEqual(
        fake.sent.map((one) => one.method),
        ["DELETE"],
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
      const denied = node(({ method }) =>
        method === "GET"
          ? { status: 403, json: { title: "Forbidden", status: 403 } }
          : { status: 202, json: { operationId: OPERATION } },
      );
      const blind = yield* alloco(["unit", "delete", UNIT], denied);
      assert.strictEqual(blind.code, EXIT.ok, "a caller who may not read it still deletes it");
      const nowhere = yield* alloco(["unit", "delete", UNIT, "--server", "not-a-url"], denied);
      const said = nowhere.err.filter((line) => line.includes("--server"));
      assert.lengthOf(said, 1, nowhere.err.join("\n"));
    }),
  );
});
