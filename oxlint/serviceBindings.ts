import type { ESTree, SourceCode, Variable } from "@oxlint/plugins";

import { resolveVariable } from "./utils.ts";

export const property = (node: ESTree.Node) =>
  node.type === "Identifier"
    ? node.name
    : node.type === "Literal" && typeof node.value === "string"
      ? node.value
      : undefined;

export const serviceBindings = (source: SourceCode) => {
  const cache = new Map<Variable, string | undefined>();

  const serviceOf = (node: ESTree.Node | undefined | null): string | undefined => {
    if (!node) return undefined;
    if (node.type === "YieldExpression") return serviceOf(node.argument);
    if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      property(node.callee.property) === "service"
    )
      return serviceOf(node.arguments[0]);
    if (
      node.type === "TSAsExpression" ||
      node.type === "ChainExpression" ||
      node.type === "TSNonNullExpression"
    )
      return serviceOf(node.expression);
    if (node.type === "MemberExpression") return property(node.property);
    if (node.type !== "Identifier") return undefined;
    const binding = resolveVariable(source, node);
    if (!binding) return node.name;
    if (cache.has(binding)) return cache.get(binding);
    cache.set(binding, undefined);
    const name = origin(binding);
    cache.set(binding, name);
    return name;
  };

  const origin = (binding: Variable): string | undefined => {
    const definition = binding.defs[0];
    const node = definition?.node;
    if (!definition || !node) return undefined;
    if (node.type === "ImportSpecifier") return property(node.imported);
    if (node.type === "VariableDeclarator") return serviceOf(node.init);
    if (definition.type !== "Parameter") return undefined;
    const annotation = definition.name.typeAnnotation?.typeAnnotation;
    if (annotation) {
      const type = source.getText(annotation).split("[")[0]?.split(".").at(-1);
      return type === "Query" ? "ReadSql" : type;
    }
    const call = node.parent;
    if (call?.type !== "CallExpression" || call.callee.type !== "MemberExpression")
      return undefined;
    const method = property(call.callee.property);
    if (method === "use" || method === "useSync") return serviceOf(call.callee.object);
    if (method === "flatMap" || method === "map") {
      if (call.arguments[1] === node) return serviceOf(call.arguments[0]);
      const parent = call.parent;
      if (
        parent.type === "CallExpression" &&
        parent.callee.type === "MemberExpression" &&
        property(parent.callee.property) === "pipe"
      )
        return serviceOf(parent.callee.object);
    }
    return undefined;
  };

  return serviceOf;
};
