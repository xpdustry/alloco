import { defineRule, type ESTree } from "@oxlint/plugins";

import { resolveVariable } from "./utils.ts";

/** `it.layer` options that isolate each test's clock (fresh layer per test or no test services). */
const ISOLATING = new Set(["buildPerTest", "excludeTestServices"]);

const isVitestLayer = (definition: {
  readonly type: string;
  readonly node: ESTree.Node;
  readonly parent?: ESTree.Node | null;
}) => {
  if (definition.type !== "ImportBinding" || definition.parent?.type !== "ImportDeclaration") {
    return false;
  }
  const { node } = definition;
  if (node.type !== "ImportSpecifier") return false;
  const name = node.imported.type === "Identifier" ? node.imported.name : node.imported.value;
  return definition.parent.source.value === "@effect/vitest" && name === "layer";
};

const isolates = (options: ESTree.Node | undefined) =>
  options?.type === "ObjectExpression" &&
  options.properties.some(
    (property) =>
      property.type === "Property" &&
      property.key.type === "Identifier" &&
      ISOLATING.has(property.key.name) &&
      property.value.type === "Literal" &&
      property.value.value === true,
  );

export const noSharedTestClock = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require `@effect/vitest`'s `layer` to build per test, so no two tests share a TestClock.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== "Identifier") return;
        const variable = resolveVariable(context.sourceCode, callee);
        if (variable === null || !variable.defs.some(isVitestLayer)) return;
        if (isolates(node.arguments[1])) return;
        context.report({
          node,
          message:
            "Pass `{ buildPerTest: true }` (or `excludeTestServices: true` for live labs): a block-built layer shares one TestClock, so one test's clock moves another's.",
        });
      },
    };
  },
});
