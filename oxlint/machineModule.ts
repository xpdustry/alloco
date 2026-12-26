import * as NodeFS from "node:fs";

import { defineRule } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

const LIBRARY = /^@typeonce\/effect-machine(?:\/|$)/u;
const PLANNER = /(?:^|\/)packages\/core\/src\/machines\/(?:Planner|TestPlanner)\.ts$/u;
const MACHINE_MODULE = /(?:^|[/#])machines\/Machine\.ts$/u;
const DEFINITION = /Machine\.ts$/u;
const TEST_CODE = /(?:\.test\.ts|\/Test[A-Z]\w*\.ts)$/u;
const PROOFS = ["TestPlanner.check(", "TestWorld.explore("];

export const machineModule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "A machine is defined in a file named *Machine.ts, whose test checks its table and runs it in a test world. Only the planner imports @typeonce/effect-machine.",
    },
  },
  create: (context) => {
    const filename = posixFilename(context.physicalFilename);
    const machines = new Set<string>();
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (LIBRARY.test(source) && !PLANNER.test(filename)) {
          context.report({
            node,
            message:
              "Define a machine with core/machines/Machine.ts: only its planner imports @typeonce/effect-machine, so that the library can be replaced.",
          });
        }
        if (!MACHINE_MODULE.test(source)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") machines.add(specifier.local.name);
        }
      },
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.object.type !== "Identifier" ||
          !machines.has(callee.object.name) ||
          callee.property.type !== "Identifier" ||
          callee.property.name !== "define" ||
          TEST_CODE.test(filename)
        ) {
          return;
        }
        if (!DEFINITION.test(filename)) {
          context.report({
            node,
            message:
              "Define a machine in a file named *Machine.ts: `bun run gen:machines` exports the machines of those files.",
          });
          return;
        }
        const test = context.physicalFilename.replace(/\.ts$/u, ".test.ts");
        const text = NodeFS.existsSync(test) ? NodeFS.readFileSync(test, "utf8") : "";
        const missing = PROOFS.filter((proof) => !text.includes(proof));
        if (missing.length === 0) return;
        context.report({
          node,
          message: `Call ${missing.join(" and ")} on this machine in ${test.replace(/^.*\//u, "")}: a machine ships with its table checked and with a run of its real handlers against a test world.`,
        });
      },
    };
  },
});
