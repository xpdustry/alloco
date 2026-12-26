import * as NodePath from "node:path";

import { describe } from "vitest";

import { machineModule } from "./machineModule.ts";
import { ruleHarness } from "./ruleHarness.ts";

const DEFINE =
  'import * as Machine from "@alloco/core/machines/Machine.ts";\nexport const M = Machine.define({});';
const at = (filename: string) => ruleHarness(machineModule, { filename });

describe("alloco/machine-module", () => {
  at("packages/core/src/machines/Planner.ts").valid(
    "lets the planner import the library",
    'import { Machine } from "@typeonce/effect-machine";',
  );

  at("packages/server/src/system/Updater.ts").invalid(
    "reports the library anywhere else",
    'import { MachineTest } from "@typeonce/effect-machine/testing";',
    [/only its planner imports/u],
  );

  at("packages/server/src/system/Updater.ts").invalid(
    "reports a machine outside a *Machine.ts file",
    DEFINE,
    [/file named \*Machine\.ts/u],
  );

  at(
    NodePath.resolve(import.meta.dirname, "../packages/server/src/system/UpdaterMachine.ts"),
  ).valid("allows a machine whose test checks its table and explores a world", DEFINE);

  at("packages/server/src/system/NoSuchMachine.ts").invalid(
    "reports a machine without such a test",
    DEFINE,
    [/TestPlanner\.check\( and TestWorld\.explore\( on this machine in NoSuchMachine\.test\.ts/u],
  );

  at("packages/core/src/machines/TestMachines.ts").valid("allows a machine of the tests", DEFINE);

  at("packages/server/src/system/Updater.ts").valid(
    "allows another define",
    'import * as Other from "./Other.ts";\nexport const M = Other.define({});',
  );
});
