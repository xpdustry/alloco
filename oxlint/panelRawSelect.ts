import { defineRule } from "@oxlint/plugins";

import { htmlTag } from "./htmlBuilder.ts";

export const panelRawSelect = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Draw selects with the shared view function in ui/." },
  },
  create(context) {
    return {
      MemberExpression(node) {
        if (htmlTag(node) !== "select") return;
        context.report({
          node,
          message:
            "Use SelectField from ui/. The browser draws a native select's list, which ignores the panel's theme and touch sizes.",
        });
      },
    };
  },
});
