import { defineRule, type ESTree } from "@oxlint/plugins";

import { attribute, contains } from "./panelButton.ts";

const CLOSES = /^(?:onClose|close)$/u;

/** Finishing is an answer, which a sheet keeps. */
const FINISHES = />\s*Done\s*</u;

/** What stands beside a button, however the button is chosen. Nothing when it is a footer by itself. */
const besideOf = (button: ESTree.JSXElement): ReadonlyArray<ESTree.Node> => {
  let inner: ESTree.Node = button;
  let outer: ESTree.Node | null = button.parent;
  while (
    outer !== null &&
    ["ConditionalExpression", "LogicalExpression", "JSXExpressionContainer"].includes(outer.type)
  ) {
    inner = outer;
    outer = outer.parent;
  }
  return outer?.type === "JSXFragment" || outer?.type === "JSXElement"
    ? outer.children.filter((child) => child !== inner)
    : [];
};

/** A dialog keeps the surface it opened on, and a phone's sheet has one way out. */
export const panelDialog = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Give a dialog one way out on a phone and one surface while it is open." },
  },
  create(context) {
    return {
      JSXElement(node) {
        const { openingElement: tag } = node;
        if (tag.name.type !== "JSXIdentifier") return;
        const { name } = tag.name;
        if (["Dialog", "FormSurface", "FormDialog"].includes(name)) {
          const side = attribute(tag, "side")?.value;
          if (
            side?.type === "JSXExpressionContainer" &&
            ["ConditionalExpression", "LogicalExpression"].includes(side.expression.type)
          )
            context.report({
              node: side,
              message:
                "A dialog that changes its side while open jumps and drops focus. Pass one side; Dialog already gives phones a sheet.",
            });
          return;
        }
        if (name !== "Button") return;
        const click = attribute(tag, "onClick")?.value;
        const size = attribute(tag, "size")?.value;
        if (
          click?.type !== "JSXExpressionContainer" ||
          click.expression.type !== "Identifier" ||
          !CLOSES.test(click.expression.name) ||
          (size && contains(size, (value) => value.includes("icon"))) ||
          FINISHES.test(context.sourceCode.getText(node))
        )
          return;
        const actions = besideOf(node).filter((each) =>
          /<(?:Gated)?Button\b/u.test(context.sourceCode.getText(each)),
        );
        if (actions.length > 0)
          context.report({
            node: tag,
            message:
              "A phone's sheet already closes by its ×. Use DialogCancel, with its own words as children, so the sheet leaves this button out.",
          });
      },
    };
  },
});
