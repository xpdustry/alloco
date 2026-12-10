/**
 * `node cores` lists the pinned cores and collapses the free ones into ranges, so a big node
 * stays a few lines; `--all` lists every core.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./Exit.ts";
import { alloco, node } from "./TestNode.ts";

const paper = {
  kind: "unit",
  unitId: "unt_01m83gn9e8ef7bz15dxksj99sv",
  name: "paper",
  projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
  projectName: "mc",
  running: true,
  cpuMillis: 2000,
};

const coresOf = (offered: ReadonlyArray<number>, pinned: ReadonlyArray<number>) => ({
  count: offered.length,
  cores: Arr.map(offered, (core) => ({
    core,
    pinned: pinned.includes(core) ? [paper] : [],
    oversubscribed: false,
  })),
});

const run = (argv: ReadonlyArray<string>, cores: object) =>
  alloco(
    ["node", "cores", ...argv],
    node(() => ({ status: 200, json: cores })),
  );

describe("cli/api node cores", () => {
  it.effect("lists pinned cores and collapses free ones into ranges", () =>
    Effect.gen(function* () {
      const sixtyFour = Arr.range(0, 63);
      const ran = yield* run([], coresOf(sixtyFour, [0, 1, 2, 3, 8, 9, 10, 11]));
      assert.strictEqual(ran.code, EXIT.ok);
      assert.lengthOf(ran.out, 1 + 8 + 2, "a header, one row per pinned core, free and totals");
      assert.match(ran.out[1] ?? "", /^0\s+-\s+mc\/paper\s+-$/u);
      assert.deepStrictEqual(ran.out.slice(-2), [
        "4-7, 12-63 free",
        "64 cores: 8 pinned, 0 oversubscribed",
      ]);
    }),
  );

  it.effect("lists every core with --all, and only free cores when nothing is pinned", () =>
    Effect.gen(function* () {
      const all = yield* run(["--all"], coresOf(Arr.range(0, 63), [0]));
      assert.lengthOf(all.out, 1 + 64 + 1);
      assert.notInclude(all.out.join("\n"), "free");

      const idle = yield* run([], coresOf([0, 1, 3], []));
      assert.deepStrictEqual(idle.out, ["0-1, 3 free", "3 cores: 0 pinned, 0 oversubscribed"]);
    }),
  );
});
