import { defineRule, type ESTree } from "@oxlint/plugins";

const DECLARES = new Set<ESTree.Node["type"]>([
  "ImportDeclaration",
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
  "ExportAllDeclaration",
  "VariableDeclaration",
  "FunctionDeclaration",
  "ClassDeclaration",
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSModuleDeclaration",
  "TSDeclareFunction",
  "TSEnumDeclaration",
  "EmptyStatement",
]);

const isDirective = (statement: ESTree.Node) =>
  statement.type === "ExpressionStatement" && statement.expression.type === "Literal";

const MESSAGE =
  "The panel's bundler treats contract modules as free of side effects and can drop this statement. Declare a value or export a function instead.";

export const contractModulePurity = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Contract modules only declare, so the panel can tree-shake them." },
  },
  create(context) {
    return {
      Program(node) {
        for (const statement of node.body) {
          const runs = !DECLARES.has(statement.type) && !isDirective(statement);
          const importsForEffect =
            statement.type === "ImportDeclaration" &&
            statement.specifiers.length === 0 &&
            context.sourceCode.getText(statement).replace(/^import\s*/u, "")[0] !== "{";
          if (runs || importsForEffect) context.report({ node: statement, message: MESSAGE });
        }
      },
      StaticBlock(node) {
        context.report({ node, message: MESSAGE });
      },
    };
  },
});
