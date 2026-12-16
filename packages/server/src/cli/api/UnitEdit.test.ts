import { Catalog } from "@alloco/contract";
/**
 * `unit edit` takes its changes from a file, flags or both, and reads the server only for what
 * neither says: its revision, and the limits a `--cpu` or `--memory` leaves as they are.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EXIT } from "./Exit.ts";
import { alloco, CURSOR, node, parsed, UNIT, unitJson } from "./TestNode.ts";
import { EXAMPLES } from "./Units.ts";

const decodeCreate = Schema.decodeUnknownExit(Schema.fromJsonString(Catalog.UnitCreate));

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

  it.effect("deploys a build from one flag, dropping the file's image", () =>
    Effect.gen(function* () {
      const build = "bld_01m83gn9e8ef7bz15dxksj99sv";
      const ran = yield* run(["--build", build]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.sent, [READ, patch({ revision: 4, process: { buildId: build } })]);
      const over = yield* run(
        ["-", "--build", build],
        `{"process":{"image":"nginx:1","cmd":["a"]}}`,
      );
      assert.deepStrictEqual(
        over.sent[1],
        patch({ revision: 4, process: { cmd: ["a"], buildId: build } }),
      );
      const both = yield* run(["--build", build, "--image", "nginx:1.29"]);
      assert.strictEqual(both.code, EXIT.invalid);
      assert.deepStrictEqual(both.sent, []);
      assert.include(both.err.join("\n"), "pass --image or --build, not both");
    }),
  );

  it.effect(
    "says an edit not waited on is not saved yet, and only then that it needs a restart",
    () =>
      Effect.gen(function* () {
        const operationId = "op_01m83gn9e8ef7bz15dxksj99sv";
        const answering = (saved: number) =>
          node(({ method }) =>
            method === "GET"
              ? { status: 200, json: { cursor: CURSOR, unit: unitJson(4) } }
              : { status: 200, json: { unit: unitJson(saved), operationId } },
          );
        const staged = yield* alloco(
          ["unit", "edit", UNIT, "--image", "nginx:1.29", "--no-wait"],
          answering(4),
        );
        assert.strictEqual(staged.code, EXIT.ok);
        assert.deepStrictEqual(staged.out, [
          `accepted, not saved yet: ${operationId} saves it; a running server then needs alloco unit restart ${UNIT}`,
          `operation: ${operationId}; follow it with: alloco operation wait ${operationId}`,
        ]);
        // New limits are saved at once and applied to the running server by the operation.
        const live = yield* alloco(
          ["unit", "edit", UNIT, "--cpu", "0.5", "--no-wait"],
          answering(5),
        );
        assert.strictEqual(live.code, EXIT.ok);
        assert.notMatch(live.out.join("\n"), /not saved|restart/u);
        assert.include(live.out, "revision: 5");
        assert.include(
          live.out,
          `operation: ${operationId}; follow it with: alloco operation wait ${operationId}`,
        );
        // Limits saved before, which the container still lacks: applied again, nothing left to save.
        const again = yield* alloco(
          ["unit", "edit", UNIT, "--cpu", "0.5", "--no-wait"],
          answering(4),
        );
        assert.notMatch(again.out.join("\n"), /not saved|restart/u);
        assert.include(
          again.out,
          `operation: ${operationId}; follow it with: alloco operation wait ${operationId}`,
        );
      }),
  );

  it.effect("takes the files its help shows as they are", () =>
    Effect.gen(function* () {
      const ran = yield* run(["-"], EXAMPLES.edit);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      const example = yield* parsed(EXAMPLES.edit);
      assert.deepStrictEqual(ran.sent[1], patch({ revision: 4, ...Object(example) }));
      for (const example of [EXAMPLES.create, EXAMPLES.build]) {
        const created = decodeCreate(example, { onExcessProperty: "error" });
        assert.strictEqual(created._tag, "Success", String(created));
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
