import { defineRule } from "@oxlint/plugins";

import { chainAttributes, contains, htmlTag, isWholeChain } from "./htmlBuilder.ts";

const DIALOG =
  "Use Dialog, FormSurface or ConfirmDialog to share phone layout, dismissal and focus.";
const DISCLOSURE = "Use Disclosure to share keyboard behavior, animation and reduced motion.";

/** Catch local copies even when the primitive import restrictions don't apply. */
export const panelSurface = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Use the panel's responsive overlays and animated disclosures." },
  },
  create(context) {
    return {
      MemberExpression(node) {
        const tag = htmlTag(node);
        if (tag === "dialog") context.report({ node, message: DIALOG });
        if (tag === "details") context.report({ node, message: DISCLOSURE });
      },
      CallExpression(node) {
        if (!isWholeChain(node)) return;
        const attributes = chainAttributes(node);
        const role = attributes.get("role");
        const isRole = (names: ReadonlyArray<string>) =>
          role !== undefined && contains(role, (value) => names.includes(value));
        if (isRole(["dialog", "alertdialog"])) context.report({ node, message: DIALOG });
        else if (
          attributes.has("aria-expanded") &&
          !attributes.has("aria-haspopup") &&
          !isRole(["treeitem", "combobox"])
        )
          context.report({ node, message: DISCLOSURE });
      },
    };
  },
});
