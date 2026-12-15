// Adapted from github.com/pingdotgg/t3code/blob/470ca63499/oxlint-plugin-t3code/rules/no-em-dash-copy.ts (MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";

// Only inspect product copy. Skip comments and regular expression literals.
const rejectMark = (mark: string, description: string, message: string) =>
  defineRule({
    meta: { type: "suggestion", docs: { description } },
    create(context) {
      const check = (node: ESTree.Node, text: string | null | undefined) => {
        if (text?.includes(mark)) context.report({ node, message });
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

export const noEmDashCopy = rejectMark(
  "\u2014",
  "Disallow em dashes in strings and JSX text that users or agents read.",
  "No em dashes in product copy. Use a period, comma, colon, or parentheses instead.",
);

export const noMiddleDotCopy = rejectMark(
  "·",
  "Disallow middle dots as separators in strings and JSX text the panel shows.",
  "No middle-dot chains in panel copy (approved panel design). Give each fact its own element, spaced by a flex gap.",
);
