import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Machines from "./Machines.ts";

describe("Machines", () => {
  it.effect("lists every machine that a *Machine.ts file defines", () =>
    Effect.gen(function* () {
      const listed = yield* Machines.listed;
      assert.deepStrictEqual(
        listed.map(({ machine, file }) => [machine.id, file]),
        [["Updater", "packages/server/src/system/UpdaterMachine.ts"]],
      );
    }).pipe(Effect.provide([BunFileSystem.layer, BunPath.layer])),
  );

  it.effect.each(Machines.machines.map((entry) => [entry.machine.id, entry] as const))(
    "%s: every branch of its table is taken, and its world holds",
    ([, { table, world }]) =>
      Effect.gen(function* () {
        const { problems } = yield* table;
        assert.deepStrictEqual(problems, []);
        const runs = yield* world;
        assert.isAbove(runs, 0);
      }),
  );
});
