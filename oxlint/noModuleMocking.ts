// Adapted from github.com/anomalyco/opencode/blob/5756d59a68/script/oxlint/anti-slop/rules/no-module-mocking.ts (MIT).
import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";

import { resolveVariable } from "./utils.ts";

const MODULE_MOCK_METHODS = new Set(["doMock", "mock", "unstable_mockModule"]);

function importedName(node: ESTree.Node): string | null {
  if (node.type !== "ImportSpecifier") return null;
  return node.imported.type === "Identifier" ? node.imported.name : node.imported.value;
}

function isTestFrameworkObject(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  if (expression.type !== "Identifier") return false;
  const named = expression.name === "vi" || expression.name === "jest";
  if (named && sourceCode.isGlobalReference(expression)) return true;
  const variable = resolveVariable(sourceCode, expression);
  if (variable === null || variable.defs.length === 0) return named;
  return variable.defs.some((definition) => {
    if (definition.type !== "ImportBinding" || definition.parent?.type !== "ImportDeclaration") {
      return false;
    }
    const source = definition.parent.source.value;
    const name = importedName(definition.node);
    return (
      (source === "vitest" && name === "vi") || (source === "@jest/globals" && name === "jest")
    );
  });
}

function isModuleMockCall(sourceCode: SourceCode, callee: ESTree.Expression): boolean {
  if (callee.type !== "MemberExpression") return false;
  if (!isTestFrameworkObject(sourceCode, callee.object)) return false;
  const { property } = callee;
  const method = callee.computed
    ? property.type === "Literal" && typeof property.value === "string"
      ? property.value
      : null
    : property.type === "Identifier"
      ? property.name
      : null;
  return method !== null && MODULE_MOCK_METHODS.has(method);
}

export const noModuleMocking = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Vitest and Jest module mocking; tests replace dependencies through Effect layers.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (node.callee.type === "Super" || node.callee.type === "V8IntrinsicExpression") return;
        if (!isModuleMockCall(context.sourceCode, node.callee)) return;
        context.report({
          node,
          message:
            "Replace module mocking with a Layer fake (e.g. FakeEngine, layerFake) provided to the test; the service seam is the real interface.",
        });
      },
    };
  },
});
