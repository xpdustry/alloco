import { describe } from "vitest";

import { contractModulePurity } from "./contractModulePurity.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(contractModulePurity, { filename: "packages/contract/src/Example.ts" });

describe("alloco/contract-module-purity", () => {
  rule.valid(
    "allows declarations, also ones that call",
    `import * as Schema from "effect/Schema";
     import type { Unit } from "./Catalog.ts";
     export * from "./Ids.ts";
     const Name = Schema.String.pipe(Schema.minLength(1));
     export class Person extends Schema.Class<Person>("Person")({ name: Name }) {}
     export const register = () => { registry.set("a", 1); };
     type Local = Unit;`,
  );
  rule.valid("allows a directive", `"use strict"; export const a = 1;`);
  rule.invalid("rejects a call for its effect", `registry.set("unit", Unit);`);
  rule.invalid("rejects an assignment", `globalThis.alloco = {};`);
  rule.invalid("rejects control flow", `if (dev) enable(); for (const id of ids) add(id);`, 2);
  rule.invalid("rejects an import for its effect", `import "./register.ts";`);
  rule.invalid("rejects a static block", `export class A { static { registry.add(A); } }`);
});
