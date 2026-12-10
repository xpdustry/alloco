/**
 * `unit edit` takes its changes from a file, flags or both, and reads the server only for what
 * neither says: its revision, and the limits a `--cpu` or `--memory` leaves as they are.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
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
  return Effect.map(
    alloco(["unit", "edit", UNIT, ...argv], fake, stdin === undefined ? {} : { stdin }),
    (ran) => ({
      ...ran,
      calls: Arr.map(fake.sent, ({ method, path, body }) => ({ method, path, body })),
    }),
  );
};

describe("cli/api unit edit", () => {
  it.effect("changes only the image from one flag, at the revision it reads", () =>
    Effect.gen(function* () {
      const ran = yield* run(["--image", "nginx:1.29"]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.calls, [
        READ,
        patch({ revision: 4, process: { image: "nginx:1.29" } }),
      ]);
    }),
  );

  it.effect("sends the revision given, without reading", () =>
    Effect.gen(function* () {
      const ran = yield* run(["--image", "nginx:1.29", "--revision", "2"]);
      assert.deepStrictEqual(ran.calls, [patch({ revision: 2, process: { image: "nginx:1.29" } })]);
    }),
  );

  it.effect("keeps the limits a size flag does not name", () =>
    Effect.gen(function* () {
      const memory = yield* run(["--memory", "2GiB"]);
      assert.deepStrictEqual(memory.calls, [
        READ,
        patch({ revision: 4, limits: { cpuMillis: 1000, memoryMiB: 2048, pidsLimit: 512 } }),
      ]);
      const both = yield* run(["--cpu", "1.5", "--memory", "512m", "--revision", "3"]);
      assert.deepStrictEqual(both.calls, [
        READ,
        patch({ revision: 3, limits: { cpuMillis: 1500, memoryMiB: 512, pidsLimit: 512 } }),
      ]);
      const millis = yield* run(["--cpu", "250m"]);
      assert.deepStrictEqual(
        millis.calls[1],
        patch({ revision: 4, limits: { cpuMillis: 250, memoryMiB: 1024, pidsLimit: 512 } }),
      );
    }),
  );

  it.effect("pins cores from a list with ranges, and unpins them", () =>
    Effect.gen(function* () {
      const pinned = yield* run(["--pin-cores", "4-7,0,1", "--revision", "4"]);
      assert.strictEqual(pinned.code, EXIT.ok);
      assert.deepStrictEqual(pinned.calls, [patch({ revision: 4, cpuPins: [0, 1, 4, 5, 6, 7] })]);
      const unpinned = yield* run(["--unpin-cores"]);
      assert.deepStrictEqual(unpinned.calls, [READ, patch({ revision: 4, cpuPins: null })]);
      for (const argv of [
        ["--pin-cores", "3-1"],
        ["--pin-cores", "a"],
        ["--pin-cores", "-1"],
        ["--pin-cores", "0,1,1"],
        ["--pin-cores", "0-3,2-5"],
        ["--pin-cores", "0", "--unpin-cores"],
      ]) {
        const refused = yield* run(argv);
        assert.strictEqual(refused.code, EXIT.invalid, argv.join(" "));
        assert.deepStrictEqual(refused.calls, []);
      }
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
      assert.deepStrictEqual(ran.calls, [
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
            ran.calls.filter((one) => one.method === "PATCH"),
            argv.join(" "),
          );
        }
      }),
  );
});
