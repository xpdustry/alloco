import { defineRule, type ESTree } from "@oxlint/plugins";

import { chainAttributes, contains, isWholeChain, rootOf } from "./htmlBuilder.ts";

/** Hidden on every render. `undefined`, a condition or a variable can leave it visible. */
const alwaysHides = (value: ESTree.Node | undefined) =>
  value?.type === "Literal" && (typeof value.value === "string" || value.value === true);

export const panelFileInput = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Open the file picker from a button of the panel." },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isWholeChain(node) || rootOf(node) !== "input") return;
        const attributes = chainAttributes(node);
        const type = attributes.get("type");
        if (type === undefined || !contains(type, (value) => value === "file")) return;
        if (alwaysHides(attributes.get("hidden"))) return;
        context.report({
          node,
          message:
            "Use HiddenFileInput from ui/ and open it from a Button. The browser draws a visible file input with its own button and words.",
        });
      },
    };
  },
});
