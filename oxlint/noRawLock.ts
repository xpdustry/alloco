import { defineRule, type ESTree } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

/** Where locks are made: everything else takes one through `Lease`. */
const HOME = /(?:^|\/)packages\/server\/src\/locks\//u;

/**
 * Semaphores of one permit used as locks outside `LockOrder.Locks`, each with why it is not ranked
 * yet. A lock taken outside the hierarchy is checked by nothing: rank one before adding it here.
 */
const RAW_LOCKS: Readonly<Record<string, string>> = {
  "packages/server/src/store/IdCounter.ts":
    "not ranked yet: a leaf around the counter file, taken under any lock that makes an ID",
  "packages/server/src/storage/DiskRoom.ts":
    "not ranked yet: a leaf around room decisions, taken under the backup and volume locks",
  "packages/server/src/catalog/DnsCheck.ts": "not ranked yet: a leaf around the zone cache",
  "packages/server/src/catalog/DnsRecords.ts":
    "not ranked yet: its pass commits, so it ranks below the commit lock, which needs placing",
  "packages/server/src/host/QuotaGuard.ts":
    "not ranked yet: it runs a probe registered from elsewhere, whose locks are not known here",
};

const LOCK_MODULES = /(?:^|[/#])locks\/(?:KeyedLock|LockOrder)\.ts$/u;
const RAW_MEMBERS = new Set(["holding", "lend"]);

const MESSAGE =
  "Take a lock through Lease (locks/Lease.ts), with a rank in LockOrder.Locks: a callback gets a lease only it can use, and the lock order is checked.";

export const noRawLock = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Locks are taken through locks/Lease.ts: no semaphore of one permit, KeyedLock or LockOrder.holding elsewhere.",
    },
  },
  create: (context) => {
    const filename = posixFilename(context.physicalFilename);
    if (HOME.test(filename)) return {};
    if (Object.keys(RAW_LOCKS).some((allowed) => filename.endsWith(allowed))) return {};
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
