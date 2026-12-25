import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, resolveVariable, unwrapExpression } from "./utils.ts";

const UID_READS = new Set(["getuid", "geteuid"]);
const EQUALITY = new Set(["===", "!==", "==", "!="]);

const MESSAGE =
  "A test that branches on running as root skips or passes silently in the other run. Tag the row `root` or `unprivileged` (vitest.config.ts decides which run takes it, and `bun run test:root` counts them).";

/** Matches `process.getuid()`, `NodeProcess.getuid?.()`, and `?? fallback` wrappers. */
const isUidRead = (node: unknown): boolean =>
  Option.exists(unwrapExpression(node), (expression) => {
    if (expression.type === "LogicalExpression" && expression.operator === "??") {
      return isUidRead(expression.left);
    }
    if (expression.type !== "CallExpression") return false;
    return Option.exists(unwrapExpression(expression.callee), (callee) =>
      callee.type === "MemberExpression"
        ? Option.exists(getPropertyName(callee.property), (name) => UID_READS.has(name))
        : false,
    );
  });

const readsUid = (sourceCode: SourceCode, node: ESTree.Expression | ESTree.PrivateIdentifier) => {
  if (isUidRead(node)) return true;
  if (node.type !== "Identifier") return false;
  const variable = resolveVariable(sourceCode, node);
  return (
    variable?.defs.some(
      (definition) =>
        definition.type === "Variable" &&
        definition.node.type === "VariableDeclarator" &&
        isUidRead(definition.node.init),
    ) ?? false
  );
};

const isZero = (node: unknown) =>
  Option.exists(
    unwrapExpression(node),
    (expression) => expression.type === "Literal" && expression.value === 0,
  );

export const noPrivilegeCheckInTests = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow comparing the uid with 0 in tests; root-only and unprivileged rows are tagged.",
    },
  },
  create(context) {
    return {
      BinaryExpression(node) {
        if (!EQUALITY.has(node.operator)) return;
        const { left, right } = node;
        const compared =
          (isZero(right) && readsUid(context.sourceCode, left)) ||
          (isZero(left) && readsUid(context.sourceCode, right));
        if (compared) context.report({ node, message: MESSAGE });
      },
    };
  },
});
