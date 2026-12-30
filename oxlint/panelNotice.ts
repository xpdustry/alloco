import { defineRule, type ESTree } from "@oxlint/plugins";

import { rootOf } from "./htmlBuilder.ts";

const NOTICES = new Set(["Callout", "ProblemBanner", "ReadState"]);
const GROUPS = new Set(["Group", "ListGroup", "TitledGroup"]);

const calledName = ({ callee }: ESTree.CallExpression) =>
  callee.type === "Identifier" ? callee.name : null;

/** The group whose card would hold `node`, unless another component or element comes between. */
const isInCard = (node: ESTree.Node): boolean => {
  let child: ESTree.Node = node;
  for (let at = node.parent; at !== null && at !== undefined; child = at, at = at.parent) {
    if (at.type === "Property" && at.key.type === "Identifier" && at.key.name === "children") {
      const call = at.parent?.parent;
      return call?.type === "CallExpression" && GROUPS.has(calledName(call) ?? "");
    }
    // What went wrong with a footer's button stands beside that button.
    if (at.type === "CallExpression" && rootOf(at) === "footer") return false;
    if (at.type === "Property" || at.type === "Program") return false;
    if (at.type === "CallExpression" && at.callee !== child && calledName(at) !== null)
      return false;
  }
  return false;
};

/** A message about a card stands above it: the card holds rows only. */
export const panelNotice = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep a group's messages above its card, not among its rows." },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = calledName(node);
        if (name === null || !NOTICES.has(name) || !isInCard(node)) return;
        context.report({
          node,
          message:
            name === "ReadState"
              ? "Spread `groupRead` into the group, so that a failed read stands above its card."
              : `Pass this ${name} in the group's \`notices\`, above its card.`,
        });
      },
    };
  },
});
