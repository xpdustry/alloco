import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, OPERATION, UNIT, unitJson } from "./TestApi.ts";

const DEPLOY = `/v1/units/${UNIT}/actions/deploy`;
const run = (...argv: ReadonlyArray<string>) =>
  alloco(
    ["unit", "deploy", UNIT, "--no-wait", ...argv],
    node(({ path }) => {
      if (path === DEPLOY) {
        return { status: 200, json: { unitId: UNIT, operationId: OPERATION, buildId: null } };
      }
      return { status: 200, json: { cursor: CURSOR, unit: unitJson(4) } };
    }),
  );

const deployed = (body: unknown) => ({ method: "POST", path: DEPLOY, body });

describe("cli/api unit deploy", () => {
  it.effect("asks for the latest version, or one step back", () =>
    Effect.gen(function* () {
      const latest = yield* run();
      assert.deepStrictEqual(latest.sent, [deployed({})]);
      const undo = yield* run("--undo");
      assert.deepStrictEqual(undo.sent, [deployed({ undo: true })]);
    }),
  );

  it.effect("sends only the part of the source that changes", () =>
    Effect.gen(function* () {
      const ran = yield* run("--ref", "next");
      assert.deepStrictEqual(ran.sent, [deployed({ source: { kind: "git", ref: "next" } })]);
    }),
  );

  it.effect("refuses an undo that also changes the source", () =>
    Effect.gen(function* () {
      const ran = yield* run("--undo", "--ref", "next");
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.deepStrictEqual(ran.sent, []);
    }),
  );
});
