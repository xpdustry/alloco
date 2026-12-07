import { defineRule, type ESTree } from "@oxlint/plugins";

const PASCAL_NAME = /^[A-Z][a-zA-Z0-9]*$/;
const ALL_CAPS = /^[A-Z0-9_]+$/;

const isComponent = (name: string, filename: string): boolean =>
  filename.endsWith(".tsx") && PASCAL_NAME.test(name) && !ALL_CAPS.test(name);

export const panelFunctionStyle = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Require function declarations for React components (.tsx PascalCase) and const arrow functions for all other functions.",
    },
    schema: [],
  },
  create(context) {
    return {
      FunctionDeclaration(node: ESTree.Function) {
        if (!node.id || node.generator) return;
        if (!isComponent(node.id.name, context.filename)) {
          context.report({
            node: node.id,
            message: `Use a const arrow function for "${node.id.name}"; reserve function declarations for React components.`,
          });
        }
      },
      VariableDeclarator(node: ESTree.VariableDeclarator) {
        if (node.id.type !== "Identifier" || node.init == null) return;
        if (
          node.init.type !== "ArrowFunctionExpression" &&
          node.init.type !== "FunctionExpression"
        ) {
          return;
        }
        if (isComponent(node.id.name, context.filename)) {
          context.report({
            node: node.id,
            message: `Use a function declaration for React component "${node.id.name}".`,
          });
        }
      },
    };
  },
});
