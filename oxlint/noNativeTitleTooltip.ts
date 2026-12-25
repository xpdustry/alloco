// Adapted from github.com/pingdotgg/t3code/blob/470ca63499/oxlint-plugin-t3code/rules/no-native-title-tooltip.ts (MIT).
import { defineRule } from "@oxlint/plugins";

import { attributesSetBy, rootOf } from "./htmlBuilder.ts";

// On these elements the title attribute names the embedded content for
// accessibility (and does not reliably produce a hover tooltip), so the styled
// Tooltip component is not a drop-in replacement.
const TITLE_IS_AN_ACCESSIBLE_NAME = new Set(["embed", "frame", "iframe", "math", "object"]);

const MESSAGE =
  "Do not use the native title attribute as a tooltip: it is unstyled, slow and unreachable by keyboard. Show the text, or wrap the element in a styled tooltip from the panel's ui/ folder.";

export const noNativeTitleTooltip = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow the native title attribute as a tooltip; use the styled tooltip.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const title = attributesSetBy(node).get("title");
        if (title === undefined || TITLE_IS_AN_ACCESSIBLE_NAME.has(rootOf(node) ?? "")) return;
        context.report({ node: title, message: MESSAGE });
      },
    };
  },
});
