import { assert, describe, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import * as Render from "./CliRender.ts";
import { capturing } from "./TestOutput.ts";

const printed = Effect.fn("printed")(function* (line: Render.Line) {
  const captured = capturing();
  yield* Effect.provideService(Render.out(line), Console.Console, captured.console);
  return captured.out[0];
});

describe("printed lines", () => {
  it.effect("spell out what would steer a terminal, and keep a program's colours alone", () =>
    Effect.gen(function* () {
      const steering = "a\u001b[2J\u0007b\nc";
      const line = yield* printed(steering);
      assert.strictEqual(line, "a\\u{1b}[2J\\u{7}b\\u{a}c");
      const program = yield* printed(Render.program(`\u001b[31m${steering}`));
      assert.strictEqual(program, "\u001b[31mab\nc\u001b[0m");
    }),
  );
});

describe("an answer", () => {
  it("shows set fields in the units their names say, and lists below their name", () => {
    const answer = {
      cursor: "c",
      volume: {
        id: "vol_1",
        capBytes: 2 ** 31,
        limits: { memoryMiB: 512, cpuMillis: 500 },
        readOnly: false,
        note: null,
        roleId: "rol_00000000000000000000000002",
        mounters: [{ unitId: "unt_1", target: "/a" }],
        yaml: "a: 1\nb: 2\n",
      },
    };
    assert.deepStrictEqual(Render.human(answer), [
      "id: vol_1",
      "capBytes: 2 GiB",
      "limits.memoryMiB: 512 MiB",
      "limits.cpuMillis: 500m",
      "readOnly: no",
      "roleId: operator",
      "mounters:",
      "  unitId=unt_1 target=/a",
      "yaml:",
      "  a: 1",
      "  b: 2",
    ]);
  });

  it("aligns a table on its cells as they are printed, and says how to read on", () => {
    const list = {
      cursor: "c",
      builds: [
        { id: "a\u001b", volume: { name: "x" } },
        { id: "b", volume: null },
      ],
      nextBefore: "b",
    };
    assert.deepStrictEqual(Render.human(list, "build=id volume.name"), [
      "BUILD    NAME",
      "a\\u{1b}  x",
      "b        -",
      "(older: --before b)",
    ]);
    assert.deepStrictEqual(Render.human({ builds: [] }, "id"), ["(none)"]);
  });
});
