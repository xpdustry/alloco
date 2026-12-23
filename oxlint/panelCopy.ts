// Adapted from github.com/pingdotgg/t3code/blob/470ca63499/oxlint-plugin-t3code/rules/no-em-dash-copy.ts (MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";

/** Each mark kept out of copy, and what to write instead. */
const MARKS = [
  ["\u2014", "No em dashes in product copy. Use a period, comma, colon, or parentheses instead."],
  [
    "·",
    "No middle-dot chains in panel copy (approved panel design). Give each fact its own element, spaced by a flex gap.",
  ],
] as const;

// Only inspect product copy. Skip comments and regular expression literals.
export const noCopyMarks = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow em dashes, and middle dots as separators, in strings and JSX text the panel shows.",
    },
  },
  create(context) {
    const check = (node: ESTree.Node, text: string | null | undefined) => {
      for (const [mark, message] of MARKS) {
        if (text?.includes(mark)) context.report({ node, message });
      }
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
