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

/** The product's name in prose. A string without a space is an identifier, and a CLI command keeps its own name. */
const LOWER_NAME =
  /(?<![\w@/.:$-])alloco(?=(?:'s|’s)?(?:[\s,;:?!]|\.?$|\.\s))(?! (?:backup|build|health|install|login|mcp|node|operation|org|project|recipe|recover|system|token|unit|update|volume)\b)/u;

// Only inspect product copy. Skip comments and regular expression literals.
export const noCopyMarks = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow em dashes, middle dots as separators, and a lowercase Alloco in strings the panel shows.",
    },
  },
  create(context) {
    const check = (node: ESTree.Node, text: string | null | undefined) => {
      for (const [mark, message] of MARKS) {
        if (text?.includes(mark)) context.report({ node, message });
      }
      if (text != null && /\s/u.test(text) && LOWER_NAME.test(text))
        context.report({ node, message: "Write Alloco with a capital A in the panel's text." });
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked);
      },
    };
  },
});
