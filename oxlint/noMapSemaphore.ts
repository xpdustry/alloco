import { defineRule, type ESTree } from "@oxlint/plugins";

const isMap = (node: ESTree.Node) => node.type === "Identifier" && node.name === "Map";

const isSemaphoreTypeName = (node: unknown): boolean => {
  if (node === null || node === undefined || typeof node !== "object" || !("type" in node)) {
    return false;
  }
  if (node.type === "Identifier" && "name" in node) return node.name === "Semaphore";
  if (node.type === "TSQualifiedName" && "left" in node && "right" in node) {
    return isSemaphoreTypeName(node.right) || isSemaphoreTypeName(node.left);
  }
  return false;
};

/** Walks a TS type AST for any `Semaphore` type reference, ignoring runtime literals and comments. */
const containsSemaphoreType = (node: unknown): boolean => {
  if (node === null || node === undefined || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsSemaphoreType);
  if (!("type" in node) || typeof node.type !== "string") return false;
  if (node.type === "TSTypeReference" && "typeName" in node && isSemaphoreTypeName(node.typeName)) {
    return true;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    if (containsSemaphoreType(value)) return true;
  }
  return false;
};

const isSemaphoreMaker = (node: ESTree.Node | undefined) =>
  node?.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  node.callee.object.type === "Identifier" &&
  node.callee.object.name === "Semaphore";

const MESSAGE =
  "Lock per key with Lease.keyed (core/locks/Lease.ts): a hand-rolled map of semaphores never evicts a key, nor orders a multi-key acquisition.";

export const noMapSemaphore = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Per-key locks go through KeyedLock, never a hand-rolled Map of semaphores.",
    },
  },
  create: (context) => ({
    TSTypeReference(node) {
      if (isMap(node.typeName) && containsSemaphoreType(node.typeArguments)) {
        context.report({ node, message: MESSAGE });
      }
    },
    NewExpression(node) {
      if (isMap(node.callee) && containsSemaphoreType(node.typeArguments)) {
        context.report({ node, message: MESSAGE });
      }
    },
    CallExpression(node) {
      const callee = node.callee;
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.type === "Identifier" &&
        callee.property.name === "set" &&
        isSemaphoreMaker(node.arguments[1])
      ) {
        context.report({ node, message: MESSAGE });
      }
    },
  }),
});
