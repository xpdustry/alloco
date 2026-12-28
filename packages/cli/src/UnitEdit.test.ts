import { Catalog } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EXIT } from "./CliErrors.ts";
import { alloco, BUILD, CURSOR, node, OPERATION, parsed, UNIT, unitJson } from "./TestApi.ts";
import { EXAMPLES } from "./UnitCommands.ts";

const decodeCreate = Schema.decodeUnknownExit(Schema.fromJsonString(Catalog.UnitCreate));
const PATH = `/v1/units/${UNIT}`;
const READ = { method: "GET", path: PATH, body: undefined };
const patch = (body: unknown) => ({ method: "PATCH", path: PATH, body });

const run = (argv: ReadonlyArray<string>, stdin?: string) =>
  alloco(
    ["unit", "edit", UNIT, ...argv],
    node(({ method }) =>
      method === "GET"
        ? { status: 200, json: { cursor: CURSOR, unit: unitJson(4) } }
        : { status: 200, json: { unit: unitJson(5), operationId: null } },
    ),
    stdin === undefined ? {} : { stdin },
  );

describe("cli/api unit edit", () => {
  it.effect("merges flags, files, revisions, limits, builds, and escaped recipe values", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [ReadonlyArray<string>, string | undefined, ReadonlyArray<unknown>]
      > = [
        [
          ["--image", "nginx:1.29"],
          undefined,
          [READ, patch({ revision: 4, process: { image: "nginx:1.29" } })],
        ],
        [
          ["--image", "nginx:1.29", "--revision", "2"],
          undefined,
          [patch({ revision: 2, process: { image: "nginx:1.29" } })],
        ],
        [
          ["-"],
          `{"recipeRevisionId":"rcv_01m9xsgm61ed5t7t0ey2fer4dq","values":{"APP_NAME":"shop"}}`,
          [
            READ,
            patch({
              revision: 4,
              recipeRevisionId: "rcv_01m9xsgm61ed5t7t0ey2fer4dq",
              values: { APP_NAME: "shop" },
            }),
          ],
        ],
        [
          ["-"],
          '{"recipeRevisionId":"rcv_01m9xsgm61ed5t7t0ey2fer4dq","values":{"APP_NAME":"$${{literal}}"}}',
          [
            READ,
            patch({
              revision: 4,
              recipeRevisionId: "rcv_01m9xsgm61ed5t7t0ey2fer4dq",
              values: { APP_NAME: "$${{literal}}" },
            }),
          ],
        ],
        [
          ["--build", BUILD],
          undefined,
          [READ, patch({ revision: 4, process: { buildId: BUILD } })],
        ],
        [
          ["-", "--build", BUILD],
          `{"process":{"image":"nginx:1","cmd":["a"]}}`,
          [READ, patch({ revision: 4, process: { cmd: ["a"], buildId: BUILD } })],
        ],
        [
          ["--memory", "2GiB"],
          undefined,
          [
            READ,
            patch({ revision: 4, limits: { cpuMillis: 1000, memoryMiB: 2048, pidsLimit: 512 } }),
          ],
        ],
        [
          ["--cpu", "1.5", "--memory", "512m", "--revision", "3"],
          undefined,
          [
            READ,
            patch({ revision: 3, limits: { cpuMillis: 1500, memoryMiB: 512, pidsLimit: 512 } }),
          ],
        ],
        [
          ["--cpu", "250m"],
          undefined,
          [
            READ,
            patch({ revision: 4, limits: { cpuMillis: 250, memoryMiB: 1024, pidsLimit: 512 } }),
          ],
        ],
        [
          ["-", "--image", "nginx:1.29"],
          `{"revision":3,"name":"front","process":{"buildId":"${BUILD}","cmd":["serve"]}}`,
          [patch({ revision: 3, name: "front", process: { cmd: ["serve"], image: "nginx:1.29" } })],
        ],
      ];
      for (const [argv, stdin, expected] of cases) {
        const ran = yield* run(argv, stdin);
        assert.strictEqual(ran.code, EXIT.ok, argv.join(" "));
        assert.deepStrictEqual(ran.sent, expected, argv.join(" "));
      }

      const exampleRan = yield* run(["-"], EXAMPLES.edit);
      assert.strictEqual(exampleRan.code, EXIT.ok);
      const exampleJson = yield* parsed(EXAMPLES.edit);
      assert.deepStrictEqual(exampleRan.sent[1], patch({ revision: 4, ...Object(exampleJson) }));
      for (const ex of [EXAMPLES.create, EXAMPLES.build]) {
        assert.strictEqual(decodeCreate(ex, { onExcessProperty: "error" })._tag, "Success");
      }
    }),
  );

  it.effect("distinguishes pending vs live --no-wait edits and refuses invalid inputs", () =>
    Effect.gen(function* () {
      const answering = (saved: number) =>
        node(({ method }) =>
          method === "GET"
            ? { status: 200, json: { cursor: CURSOR, unit: unitJson(4) } }
            : { status: 200, json: { unit: unitJson(saved), operationId: OPERATION } },
        );
      const staged = yield* alloco(
        ["unit", "edit", UNIT, "--image", "nginx:1.29", "--no-wait"],
        answering(4),
      );
      assert.deepStrictEqual(staged.out, [
        `edit pending. Once saved, restart a running server with alloco unit restart ${UNIT}`,
        `operation: ${OPERATION}; follow it with: alloco operation wait ${OPERATION}`,
      ]);
      const live = yield* alloco(["unit", "edit", UNIT, "--cpu", "0.5", "--no-wait"], answering(5));
      assert.notMatch(live.out.join("\n"), /not saved|restart/u);
      assert.include(live.out, "revision: 5");

      for (const [argv, stdin] of [
        [[]],
        [["--build", BUILD, "--image", "nginx:1.29"]],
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
