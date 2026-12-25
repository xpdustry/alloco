import { defineRule, type ESTree } from "@oxlint/plugins";

import { contains, viewCall } from "./htmlBuilder.ts";

const CLOSE_MESSAGE = /(?:Close|Closed|Cancel|Cancelled|Dismiss|Dismissed)$/u;

const messageName = (node: ESTree.Node | undefined): string | null => {
  if (node?.type === "CallExpression") return messageName(node.callee);
  if (node?.type === "MemberExpression") return messageName(node.property);
  return node?.type === "Identifier" ? node.name : null;
};

/** What stands beside a button in a list, once the footer of a dialog holds that list. */
const besideInFooter = (button: ESTree.Node): ReadonlyArray<ESTree.Node> => {
  let inner: ESTree.Node = button;
  let outer: ESTree.Node | null = button.parent;
  while (
    outer !== null &&
    ["ConditionalExpression", "LogicalExpression", "ParenthesizedExpression"].includes(outer.type)
  ) {
    inner = outer;
    outer = outer.parent;
  }
  const listed: ReadonlyArray<ESTree.Node | null> =
    outer?.type === "ArrayExpression"
      ? outer.elements
      : outer?.type === "CallExpression"
        ? outer.arguments
        : [];
  let above = outer;
  while (
    above !== null &&
    !(above.type === "Property" && above.key.type === "Identifier" && above.key.name === "footer")
  )
    above = above.parent;
  return above === null ? [] : listed.flatMap((each) => (each && each !== inner ? [each] : []));
};

const WAY_OUT =
  "A phone's sheet already closes by its ×. Use DialogCancel, with its own words, so the sheet leaves this button out.";

export const panelDialog = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Give a dialog one way out on a phone." },
  },
  create(context) {
    return {
      CallExpression(node) {
        const view = viewCall(node);
        if (view === null || view.name !== "Button") return;
        const { options } = view;
        const size = options.get("size");
        const shown = options.get("children");
        if (
          !CLOSE_MESSAGE.test(messageName(options.get("onPress")) ?? "") ||
          (size && contains(size, (value) => value.includes("icon"))) ||
          (shown && /["'`]Done["'`]/u.test(context.sourceCode.getText(shown)))
        )
          return;
        const actions = besideInFooter(node).filter((each) =>
          /\bButton\(/u.test(context.sourceCode.getText(each)),
        );
        if (actions.length > 0) context.report({ node, message: WAY_OUT });
      },
    };
  },
});
