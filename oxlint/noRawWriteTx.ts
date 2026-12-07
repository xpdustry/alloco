import { defineRule, type ESTree } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

/** Only `store/Commit.ts` owns `CommitCoordinator` and may open write transactions directly. */
const COMMIT = /(?:^|\/)store\/Commit(?:\.test)?\.ts$/u;

/** Matches write-connection receivers (`WriteDb`, `writeDb`, `write`, `writer`). */
const WRITE_RECEIVER = /^write/iu;

const memberName = (node: ESTree.MemberExpression) =>
  !node.computed && node.property.type === "Identifier" ? node.property.name : undefined;

const receiverName = (node: ESTree.Expression): string | undefined => {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") return memberName(node);
  return undefined;
};

const isWriteDbTag = (node: ESTree.Expression | null | undefined): boolean => {
  if (node === null || node === undefined) return false;
  const name = receiverName(node);
  return name !== undefined && WRITE_RECEIVER.test(name);
};

const isYieldedWriteDb = (node: ESTree.Expression | null | undefined): boolean =>
  node?.type === "YieldExpression" && isWriteDbTag(node.argument);

export const noRawWriteTx = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Write transactions and afterCommit hooks go through CommitCoordinator in store/Commit.ts.",
    },
  },
  create: (context) => {
    if (COMMIT.test(posixFilename(context.physicalFilename))) {
      return {};
    }
    const writeBindings = new Set<string>();
    return {
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && isYieldedWriteDb(node.init)) {
          writeBindings.add(node.id.name);
        }
      },
      CallExpression(node) {
        if (node.callee.type !== "MemberExpression") return;
        const name = memberName(node.callee);
        if (name === "afterCommit") {
          context.report({
            node: node.callee,
            message:
              "afterCommit releases the connection before its callbacks run and keeps no cross-commit order; return hotUpdates and an eventBatch from a CommitCoordinator commit instead.",
          });
          return;
        }
        if (name !== "withTransaction") return;
        const target = node.callee.object;
        const receiver = receiverName(target);
        const isWriteReceiver =
          isYieldedWriteDb(target) ||
          (target.type === "Identifier" && writeBindings.has(target.name)) ||
          (receiver !== undefined && WRITE_RECEIVER.test(receiver));
        if (isWriteReceiver) {
          context.report({
            node: node.callee,
            message:
              "Open WriteDb transactions through CommitCoordinator (store/Commit.ts): it serializes commits, runs them uninterruptibly and bumps event_seq.",
          });
        }
      },
    };
  },
});
