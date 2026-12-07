// Adapted from github.com/pingdotgg/t3code/blob/470ca63499/oxlint-plugin-t3code/rules/no-manual-memo.ts (MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";

const MANUAL_MEMO_HOOKS = new Set(["useCallback", "useMemo"]);
// "use no forget" and an unexplained "use no memo" skip a component the compiler would bail on,
// which hides the bailout from the coverage checks as much as "use memo" does.
const MEMO_DIRECTIVES = new Set(["use memo", "use no memo", "use no forget"]);

function manualMemoHookName(callee: ESTree.Node): string | null {
  if (callee.type === "Identifier") {
    return MANUAL_MEMO_HOOKS.has(callee.name) ? callee.name : null;
  }
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "React" &&
    callee.property.type === "Identifier" &&
    MANUAL_MEMO_HOOKS.has(callee.property.name)
  ) {
    return callee.property.name;
  }
  return null;
}

const hasText = (comments: ReadonlyArray<ESTree.Comment>) =>
  comments.some((comment) => comment.value.replace(/[\s*]/gu, "") !== "");

export const noManualMemo = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        'Disallow useCallback, useMemo and memo directives in files the React Compiler compiles; "use no memo" is allowed with a comment saying why.',
    },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;
    // Accepts a comment directly above the directive or trailing on the same line.
    const explained = (node: ESTree.Node) => {
      const above = sourceCode
        .getCommentsBefore(node)
        .filter((comment) => comment.loc.end.line >= node.loc.start.line - 1);
      const trailing = sourceCode
        .getCommentsAfter(node)
        .filter((comment) => comment.loc.start.line === node.loc.end.line);
      return hasText(above) || hasText(trailing);
    };
    return {
      ExpressionStatement(node) {
        if (typeof node.directive !== "string" || !MEMO_DIRECTIVES.has(node.directive)) return;
        // Interior-mutable objects (e.g. TanStack Table v9 table/row/cell) keep one identity
        // while their contents change, so compiled components cache stale reads; allow an
        // explained opt-out.
        if (node.directive === "use no memo" && explained(node)) return;
        context.report({
          node,
          message:
            node.directive === "use memo"
              ? 'Drop "use memo": restructure so the compiler caches this on its own, e.g. move plain uses of a value before the hook call that splits its scope, or inline the helper.'
              : node.directive === "use no memo"
                ? 'Say why next to "use no memo": name the interior-mutable object it receives (e.g. TanStack Table v9 table/row/cell) in a comment above or after the directive, or fix the code the compiler cannot prove safe.'
                : `Drop "${node.directive}": fix the code the compiler cannot prove safe instead of skipping it.`,
        });
      },
      CallExpression(node) {
        const name = manualMemoHookName(node.callee);
        if (name === null) return;
        context.report({
          node: node.callee,
          message: `Drop ${name}: the React Compiler memoizes this file. Write the plain value or function.`,
        });
      },
    };
  },
});
