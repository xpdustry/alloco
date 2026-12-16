/**
 * `unit edit` takes its changes from a file, flags or both, and reads the server only for what
 * neither says: its revision, and the limits a `--cpu` or `--memory` leaves as they are.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./Exit.ts";
import { alloco, CURSOR, node, UNIT, unitJson } from "./TestNode.ts";

const PATH = `/v1/units/${UNIT}`;
const READ = { method: "GET", path: PATH, body: undefined };
const patch = (body: unknown) => ({ method: "PATCH", path: PATH, body });

const server = () =>
  node(({ method }) =>
    method === "GET"
      ? { status: 200, json: { cursor: CURSOR, unit: unitJson(4) } }
      : { status: 200, json: { unit: unitJson(5), operationId: null } },
  );

const run = (argv: ReadonlyArray<string>, stdin?: string) => {
  const fake = server();
  return alloco(["unit", "edit", UNIT, ...argv], fake, stdin === undefined ? {} : { stdin });
};

describe("cli/api unit edit", () => {
  it.effect("changes only the image from one flag, at the revision it reads", () =>
    Effect.gen(function* () {
      const ran = yield* run(["--image", "nginx:1.29"]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.sent, [
        READ,
        patch({ revision: 4, process: { image: "nginx:1.29" } }),
      ]);
    }),
  );

  it.effect("moves to a revision with the values it needs, in one request", () =>
    Effect.gen(function* () {
      const file = `{"recipeRevisionId":"rcv_01m9xsgm61ed5t7t0ey2fer4dq","values":{"APP_NAME":"shop"}}`;
      const ran = yield* run(["-"], file);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.sent, [
        READ,
        patch({
          revision: 4,
          recipeRevisionId: "rcv_01m9xsgm61ed5t7t0ey2fer4dq",
          values: { APP_NAME: "shop" },
        }),
      ]);
    }),
  );

  it.effect("sends escaped values as written, decoding them once", () =>
    Effect.gen(function* () {
      for (const value of ["$${{literal}}", "$$${{literal}}"]) {
        const values = { APP_NAME: value };
        const file = `{"recipeRevisionId":"rcv_01m9xsgm61ed5t7t0ey2fer4dq","values":{"APP_NAME":"${value}"}}`;
        const ran = yield* run(["-"], file);
        assert.strictEqual(ran.code, EXIT.ok, value);
        assert.deepStrictEqual(
          ran.sent,
          [
            READ,
            patch({ revision: 4, recipeRevisionId: "rcv_01m9xsgm61ed5t7t0ey2fer4dq", values }),
          ],
          value,
        );
      }
    }),
  );

  it.effect("sends the revision given, without reading", () =>
    Effect.gen(function* () {
      const ran = yield* run(["--image", "nginx:1.29", "--revision", "2"]);
      assert.deepStrictEqual(ran.sent, [patch({ revision: 2, process: { image: "nginx:1.29" } })]);
    }),
  );

  it.effect("keeps the limits a size flag does not name", () =>
    Effect.gen(function* () {
      const memory = yield* run(["--memory", "2GiB"]);
      assert.deepStrictEqual(memory.sent, [
        READ,
        patch({ revision: 4, limits: { cpuMillis: 1000, memoryMiB: 2048, pidsLimit: 512 } }),
      ]);
      const both = yield* run(["--cpu", "1.5", "--memory", "512m", "--revision", "3"]);
      assert.deepStrictEqual(both.sent, [
        READ,
        patch({ revision: 3, limits: { cpuMillis: 1500, memoryMiB: 512, pidsLimit: 512 } }),
      ]);
      const millis = yield* run(["--cpu", "250m"]);
      assert.deepStrictEqual(
        millis.sent[1],
        patch({ revision: 4, limits: { cpuMillis: 250, memoryMiB: 1024, pidsLimit: 512 } }),
      );
    }),
  );

  it.effect("lays flags over a file whose revision is its own", () =>
    Effect.gen(function* () {
      const file = `{
        "revision": 3,
        "name": "front",
        "process": { "buildId": "bld_01m83gn9e8ef7bz15dxksj99sv", "cmd": ["serve"] }
      }`;
      const ran = yield* run(["-", "--image", "nginx:1.29"], file);
      assert.deepStrictEqual(ran.sent, [
        patch({ revision: 3, name: "front", process: { cmd: ["serve"], image: "nginx:1.29" } }),
      ]);
    }),
  );

  it.effect(
    "refuses nothing to change, a size without a unit and a key the edit does not take",
    () =>
      Effect.gen(function* () {
        for (const [argv, stdin] of [
          [[]],
          [["--memory", "512"]],
          [["--cpu", "fast"]],
          [["-"], `{"image":"nginx:1.29"}`],
          [["--image", "alloco.local/mine"]],
        ] as const) {
          const ran = yield* run(argv, stdin);
          assert.strictEqual(ran.code, EXIT.invalid, argv.join(" "));
          assert.isEmpty(
            ran.sent.filter((one) => one.method === "PATCH"),
            argv.join(" "),
          );
        }
      }),
  );
});
