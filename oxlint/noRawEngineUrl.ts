import { defineRule, type ESTree } from "@oxlint/plugins";

/** Helper functions in `engine/Live.ts` that accept the URL path as their second argument. */
const HELPERS = new Set(["get", "post", "del"]);
const METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "make"]);

const memberName = (node: ESTree.Expression): string | undefined =>
  node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier"
    ? node.property.name
    : undefined;

const isRequestBuilder = (callee: ESTree.Expression): boolean => {
  if (callee.type === "CallExpression") return isRequestBuilder(callee.callee);
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "HttpClientRequest" &&
    METHODS.has(memberName(callee) ?? "")
  );
};

/** Returns the URL argument node if `node` is an engine request builder call. */
const urlArgument = (node: ESTree.CallExpression): ESTree.Node | undefined => {
  if (node.callee.type === "Identifier" && HELPERS.has(node.callee.name)) return node.arguments[1];
  // `HttpClientRequest.make(method)` returns the builder; only its call takes the URL.
  if (memberName(node.callee) === "make") return undefined;
  return isRequestBuilder(node.callee) ? node.arguments[0] : undefined;
};

const isRaw = (node: ESTree.Node | undefined) =>
  node?.type === "TemplateLiteral" ||
  node?.type === "Literal" ||
  (node?.type === "BinaryExpression" && node.operator === "+");

export const noRawEngineUrl = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Docker API paths are built with the dockerPath tag and queries passed as urlParams, never spliced into a string.",
    },
  },
  create: (context) => ({
    CallExpression(node) {
      const url = urlArgument(node);
      if (url !== undefined && isRaw(url)) {
        context.report({
          node: url,
          message:
            "Build this path with dockerPath`...` so every id is one encoded segment, and pass the query as urlParams: a spliced id can add a segment or a query of its own.",
        });
      }
    },
  }),
});
