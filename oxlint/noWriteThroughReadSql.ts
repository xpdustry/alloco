import { defineRule } from "@oxlint/plugins";

import { property, serviceBindings } from "./serviceBindings.ts";
import { posixFilename } from "./utils.ts";

const OWNERS = /\/store\/(?:migrations\/[^/]+|OfflineStore|TestStore|WriteDb)\.ts$/u;
const WRITE_MEMBERS = new Set(["unsafe", "insert", "update", "updateValues"]);
const QUOTED =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/gu;
const MUTATION =
  /\b(?:insert|update|delete|create|drop|alter|attach|detach|vacuum|reindex|analyze|begin|commit|rollback|savepoint|replace\s+into)\b/iu;
const CONTROL = /(?:^|;)\s*(?:release|end)\b/iu;
const PRAGMA =
  /\bpragma\s+(?:\w+\.)?(?!table_info\b|table_xinfo\b|index_info\b|index_list\b|foreign_key_list\b)(?:\w+\s*[=(]|(?:wal_checkpoint|optimize|incremental_vacuum|shrink_memory)\b)/iu;
const MESSAGE = "Use WriteSql inside a commit for SQL mutations.";

const mutates = (sql: string) => {
  const plain = sql.replace(QUOTED, " ");
  return MUTATION.test(plain) || CONTROL.test(plain) || PRAGMA.test(plain);
};

export const noWriteThroughReadSql = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Use ReadSql for queries and WriteSql for mutations." },
  },
  create(context) {
    const serviceOf = serviceBindings(context.sourceCode);
    return {
      ImportDeclaration(node) {
        if (node.importKind === "type" || OWNERS.test(posixFilename(context.physicalFilename)))
          return;
        const path = node.source.value;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
          if (
            path === "effect/sql/SqlClient" ||
            (path === "effect/sql" &&
              (specifier.type !== "ImportSpecifier" ||
                property(specifier.imported) === "SqlClient"))
          ) {
            context.report({
              node: specifier,
              message: "Use ReadSql or WriteSql instead of the raw SQL service.",
            });
          }
        }
      },
      TaggedTemplateExpression(node) {
        if (
          serviceOf(node.tag) === "ReadSql" &&
          mutates(node.quasi.quasis.map((q) => q.value.cooked ?? q.value.raw).join(" ? "))
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
      MemberExpression(node) {
        const name = property(node.property);
        if (
          !name ||
          (!WRITE_MEMBERS.has(name) && name !== "literal") ||
          serviceOf(node.object) !== "ReadSql"
        )
          return;
        if (name === "literal") {
          const call = node.parent;
          if (call.type !== "CallExpression") return;
          const arg = call.arguments[0];
          if (arg?.type !== "Literal" || typeof arg.value !== "string" || !mutates(arg.value))
            return;
        }
        context.report({ node, message: MESSAGE });
      },
    };
  },
});
