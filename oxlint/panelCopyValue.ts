import { defineRule, type ESTree } from "@oxlint/plugins";

const LOOK = /(?:^|[\s:[_.])!?(?:copy-value|copy-unfold|cursor-copy)(?=$|[\s\]:>_])/u;

const nameOf = (node: ESTree.MemberExpression) => {
  if (node.property.type === "Identifier" && !node.computed) return node.property.name;
  return node.property.type === "Literal" ? node.property.value : null;
};

/** One value, one glyph, one button: a second way to copy is a second look and a second fallback. */
export const panelCopyValue = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Keep the clipboard and the look of a copyable value in ui/CopyValue.tsx.",
    },
  },
  create(context) {
    const clipboard = (node: ESTree.Node) =>
      context.report({
        node,
        message:
          "Show the value with CopyValue. A menu entry or a button that names what it copies calls copy() from ui/CopyValue.tsx.",
      });
    const look = (node: ESTree.Node, value: string) => {
      if (LOOK.test(value))
        context.report({
          node,
          message:
            "Only ui/CopyValue.tsx looks like it copies. Render CopyValue, or use copy-room on the row that needs space for touch.",
        });
    };
    return {
      MemberExpression(node) {
        if (nameOf(node) === "clipboard") clipboard(node);
      },
      // const { clipboard } = navigator
      Property(node) {
        if (
          node.parent.type === "ObjectPattern" &&
          node.key.type === "Identifier" &&
          node.key.name === "clipboard"
        )
          clipboard(node);
      },
      Literal(node) {
        if (typeof node.value === "string") look(node, node.value);
      },
      TemplateElement(node) {
        look(node, node.value.raw);
      },
    };
  },
});
