import { defineRule } from "@oxlint/plugins";

/** Catch local copies even when the primitive import restrictions don't apply. */
export const panelSurface = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Use the panel's responsive overlays and animated disclosures." },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        const tag = node.name.type === "JSXIdentifier" ? node.name.name : null;
        let role;
        let expanded = false;
        let popup = false;
        for (const attr of node.attributes) {
          if (attr.type !== "JSXAttribute" || attr.name.type !== "JSXIdentifier") continue;
          const name = attr.name.name;
          if (name === "role") {
            const value =
              attr.value?.type === "JSXExpressionContainer" ? attr.value.expression : attr.value;
            if (value?.type === "Literal") role = value.value;
          }
          if (name === "aria-expanded") expanded = true;
          if (name === "aria-haspopup") popup = true;
        }
        if (tag === "dialog" || role === "dialog" || role === "alertdialog") {
          context.report({
            node,
            message:
              "Use Dialog, FormSurface or ConfirmDialog to share phone layout, dismissal and focus.",
          });
        } else if (
          tag === "details" ||
          (expanded && !popup && role !== "treeitem" && role !== "combobox")
        ) {
          context.report({
            node,
            message:
              "Use Disclosure.Trigger and Disclosure.Panel to share keyboard behavior, animation and reduced motion.",
          });
        }
      },
    };
  },
});
