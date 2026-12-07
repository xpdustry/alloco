import { defineRule, type ESTree } from "@oxlint/plugins";

const MIDDLE_DOT = "·";

const MESSAGE =
  "No middle-dot chains in panel copy (approved panel design). Give each fact its own element, spaced by a flex gap.";

// Comments are not product copy, so only string and JSX text nodes are checked.
export const noMiddleDotCopy = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow middle dots as separators in strings and JSX text the panel shows.",
    },
  },
  create(context) {
    const check = (node: ESTree.Node, text: string | null | undefined) => {
      if (text?.includes(MIDDLE_DOT)) context.report({ node, message: MESSAGE });
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked);
      },
      JSXText(node) {
        check(node, node.value);
      },
    };
  },
});
