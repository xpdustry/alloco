import { defineRule, type ESTree } from "@oxlint/plugins";

import { partsOf } from "./noWidthKeyedTargetSize.ts";

const nameOf = (node: ESTree.MemberExpression) =>
  node.property.type === "Identifier" && !node.computed ? node.property.name : null;

/** The frame a screen lives in: a phone's header above, the dock and the keyboard below. */
export const panelViewport = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep clear of the header, the dock and the keyboard through the frame." },
  },
  create(context) {
    const checkClasses = (node: ESTree.Node, text: string) => {
      const utilities = text.split(/\s+/u).map((token) => partsOf(token).at(-1) ?? "");
      const has = (utility: string) => utilities.includes(utility);
      if (has("sticky") && has("top-0"))
        context.report({
          node,
          message:
            "A phone's header covers what sticks to top-0. Use top-screen, and own-scroller on a pane that scrolls by itself.",
        });
      if (has("fixed") && utilities.some((each) => /^-?bottom-/u.test(each)))
        context.report({
          node,
          message:
            "What floats at the foot of the screen shares it with the dock, the pill and the keyboard. Add its height to --floor in styles/dock.css and place it there.",
        });
    };
    return {
      MemberExpression(node) {
        const name = nameOf(node);
        if (name === "innerHeight")
          context.report({
            node,
            message:
              "Safari shrinks innerHeight with the keyboard. Use document.documentElement.clientHeight for the whole frame, or --vv-height for the part left visible.",
          });
        if (name === "startViewTransition")
          context.report({
            node,
            message:
              "A view transition drops taps until it ends. The shell already moves screens; use Disclosure or a motion-safe transition for the rest.",
          });
      },
      Literal(node) {
        if (typeof node.value === "string") checkClasses(node, node.value);
      },
      TemplateElement(node) {
        checkClasses(node, node.value.raw);
      },
    };
  },
});
