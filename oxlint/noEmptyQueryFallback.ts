import { defineRule, type ESTree } from "@oxlint/plugins";

const MESSAGE =
  "A read that failed or is still loading is not empty: render it through `remoteOf` and `Remote`/`Loaded` (src/api/remote.ts), or say why an empty stand-in is right with `-- <reason>`.";

/** Matches empty fallback values (`[]`, `{}`, `0`, `""`, `new Map()`, `new Set()`). */
const isEmptyStandIn = (node: ESTree.Expression): boolean => {
  switch (node.type) {
    case "ArrayExpression":
      return node.elements.length === 0;
    case "ObjectExpression":
      return node.properties.length === 0;
    case "Literal":
      return node.value === 0 || node.value === "";
    case "NewExpression":
      return (
        node.callee.type === "Identifier" &&
        (node.callee.name === "Map" || node.callee.name === "Set") &&
        node.arguments.length === 0
      );
    default:
      return false;
  }
};

/**
 * Returns whether `node` reads a raw query's `data` property (`query.data`, `query.data?.units`).
 * `dataOf(read)` is excluded because it goes through `remoteOf`, which surfaces failures.
 */
const readsData = (node: ESTree.Node): boolean => {
  switch (node.type) {
    case "ChainExpression":
      return readsData(node.expression);
    case "MemberExpression":
      return (
        (!node.computed && node.property.type === "Identifier" && node.property.name === "data") ||
        readsData(node.object)
      );
    default:
      return false;
  }
};

export const noEmptyQueryFallback = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow turning a query's missing data into an empty list, count or text: a failure would show as nothing.",
    },
  },
  create(context) {
    return {
      LogicalExpression(node) {
        if (node.operator !== "??") return;
        if (readsData(node.left) && isEmptyStandIn(node.right)) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
