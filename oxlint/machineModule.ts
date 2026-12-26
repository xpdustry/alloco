import { defineRule } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

const MACHINE_MODULE = /(?:^|[/#])machines\/Machine\.ts$/u;
const DEFINITION = /Machine\.ts$/u;
const TEST_CODE = /(?:\.test\.ts|\/Test[A-Z]\w*\.ts)$/u;

export const machineModule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "A machine is defined in a file named *Machine.ts: those are the files whose machines must be in the registry.",
    },
  },
  create: (context) => {
    const filename = posixFilename(context.physicalFilename);
    const machines = new Set<string>();
    return {
      ImportDeclaration(node) {
        if (!MACHINE_MODULE.test(node.source.value)) return;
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
        if (DEFINITION.test(filename)) return;
        context.report({
          node,
          message:
            "Define a machine in a file named *Machine.ts: the check of scripts/Machines.ts finds the machines of those files, and refuses one that is not in its list.",
        });
      },
    };
  },
});
