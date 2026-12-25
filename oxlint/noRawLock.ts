import { defineRule, type ESTree } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

const HOME = /(?:^|\/)packages\/core\/src\/locks\//u;

const LOCK_MODULES = /(?:^|[/#])locks\/(?:KeyedLock|LockOrder)\.ts$/u;
const RAW_MEMBERS = new Set(["holding", "lend"]);

const MESSAGE =
  "Take a lock through Lease (core/locks/Lease.ts), with a rank in LockOrder.Locks: a callback gets a lease only it can use, and the lock order is checked.";

export const noRawLock = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Locks are taken through core/locks/Lease.ts: no semaphore of one permit, KeyedLock or LockOrder.holding elsewhere.",
    },
  },
  create: (context) => {
    const filename = posixFilename(context.physicalFilename);
    if (HOME.test(filename)) return {};
    const semaphores = new Set<string>();
    const lockOrders = new Set<string>();
    const isOne = (node: ESTree.Node | undefined) => node?.type === "Literal" && node.value === 1;
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (/(?:^|\/)KeyedLock\.ts$/u.test(source)) {
          context.report({ node, message: MESSAGE });
          return;
        }
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.imported.type === "Identifier" &&
            LOCK_MODULES.test(source) &&
            RAW_MEMBERS.has(specifier.imported.name)
          ) {
            context.report({ node: specifier, message: MESSAGE });
          }
          if (specifier.type !== "ImportNamespaceSpecifier") continue;
          if (source === "effect/Semaphore") semaphores.add(specifier.local.name);
          if (LOCK_MODULES.test(source)) lockOrders.add(specifier.local.name);
        }
      },
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.object.type === "Identifier" &&
          semaphores.has(callee.object.name) &&
          callee.property.type === "Identifier" &&
          (callee.property.name === "make" || callee.property.name === "makeUnsafe") &&
          isOne(node.arguments[0])
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
      MemberExpression(node) {
        if (
          !node.computed &&
          node.object.type === "Identifier" &&
          lockOrders.has(node.object.name) &&
          node.property.type === "Identifier" &&
          RAW_MEMBERS.has(node.property.name)
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
