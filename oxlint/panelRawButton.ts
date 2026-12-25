import { defineRule } from "@oxlint/plugins";

import { htmlTag } from "./htmlBuilder.ts";

export const panelRawButton = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Draw buttons with the shared view functions in ui/." },
  },
  create(context) {
    return {
      MemberExpression(node) {
        if (htmlTag(node) !== "button") return;
        context.report({
          node,
          message:
            "Use Button or Menu from ui/. They share the sizes, the focus ring and the touch target. Add a view function to ui/ for a new kind of button.",
        });
      },
    };
  },
});
