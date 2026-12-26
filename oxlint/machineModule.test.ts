import { describe } from "vitest";

import { machineModule } from "./machineModule.ts";
import { ruleHarness } from "./ruleHarness.ts";

const DEFINE =
  'import * as Machine from "@alloco/core/machines/Machine.ts";\nexport const M = Machine.define({});';
const at = (filename: string) => ruleHarness(machineModule, { filename });

describe("alloco/machine-module", () => {
  at("packages/server/src/system/Updater.ts").invalid(
    "reports a machine outside a *Machine.ts file",
    DEFINE,
    [/file named \*Machine\.ts/u],
  );

  at("packages/server/src/system/UpdaterMachine.ts").valid(
    "allows a machine in a *Machine.ts file",
    DEFINE,
  );

  at("packages/core/src/machines/TestMachines.ts").valid("allows a machine of the tests", DEFINE);

  at("packages/server/src/system/Updater.ts").valid(
    "allows another define",
    'import * as Other from "./Other.ts";\nexport const M = Other.define({});',
  );
});
