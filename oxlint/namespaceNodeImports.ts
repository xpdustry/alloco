// Adapted from github.com/pingdotgg/t3code/blob/ed3f965e07/oxlint-plugin-t3code/rules/namespace-node-imports.ts (MIT).
import { defineRule } from "@oxlint/plugins";

import { pascalCase } from "./pascalCase.ts";

const MODULE_ALIASES = new Map([
  ["assert/strict", "Assert"],
  ["fs/promises", "FSP"],
]);

const SEGMENT_ALIASES = new Map([
  ["ffi", "FFI"],
  ["fs", "FS"],
  ["os", "OS"],
  ["url", "URL"],
  ["vm", "VM"],
]);

const expectedAlias = (source: string) => {
  const builtin = source.startsWith("bun:") ? "Bun" : "Node";
  const module = source.slice(source.indexOf(":") + 1);
  const alias =
    MODULE_ALIASES.get(module) ??
    module
      .split("/")
      .map((segment) => SEGMENT_ALIASES.get(segment) ?? pascalCase(segment))
      .join("");
  return `${builtin}${alias}`;
};

export const namespaceNodeImports = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Import each Node or Bun builtin as one namespace, named for its module.",
    },
  },
  create: (context) => ({
    ImportDeclaration(node) {
      const source = node.source.value;
      if (!source.startsWith("node:") && !source.startsWith("bun:")) {
        return;
      }
      const expected = expectedAlias(source);
      const [only, ...others] = node.specifiers;
      if (
        only?.type === "ImportNamespaceSpecifier" &&
        others.length === 0 &&
        only.local.name === expected
      ) {
        return;
      }
      context.report({ node, message: `Import ${source} as \`import * as ${expected}\`.` });
    },
  }),
});
