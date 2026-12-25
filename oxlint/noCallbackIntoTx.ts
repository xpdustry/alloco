import { defineRule, type ESTree } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

/** Modules that open transactions; their bodies take callbacks by design. */
const TRANSACTION_OWNERS = /(?:^|\/)(?:store\/Commit|store\/ReadDb|access\/Authorizer)\.ts$/u;

type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

const isFunction = (node: ESTree.Node | null | undefined): node is FunctionNode =>
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionExpression" ||
  node?.type === "FunctionDeclaration";

/** Returns the function bound by an export, unwrapping `Effect.fn(...)(...)`-style calls. */
const exportedFunction = (node: ESTree.Node | null | undefined): FunctionNode | undefined => {
  if (isFunction(node)) return node;
  if (node?.type !== "CallExpression") return undefined;
  for (const argument of node.arguments) {
    if (isFunction(argument)) return argument;
  }
  return node.callee.type === "CallExpression" ? exportedFunction(node.callee) : undefined;
};

const annotationOf = (param: ESTree.Node): ESTree.TSType | undefined => {
  const target = param.type === "AssignmentPattern" ? param.left : param;
  if (target.type !== "Identifier" && target.type !== "ObjectPattern") return undefined;
  return target.typeAnnotation?.typeAnnotation ?? undefined;
};

const typeName = (name: ESTree.TSTypeName): string =>
  name.type === "Identifier"
    ? name.name
    : name.type === "TSQualifiedName"
      ? `${typeName(name.left)}.${name.right.name}`
      : "this";

const isSqlClient = (type: ESTree.TSType | undefined): boolean =>
  type?.type === "TSIndexedAccessType"
    ? isSqlClient(type.objectType)
    : type?.type === "TSUnionType"
      ? type.types.some(isSqlClient)
      : type?.type === "TSTypeReference" &&
        ["SqlClient", "SqlClient.SqlClient", "ReadSql", "WriteSql", "Tx", "Query"].includes(
          typeName(type.typeName),
        );

const isCallback = (type: ESTree.TSType | undefined): boolean =>
  type?.type === "TSFunctionType" ||
  (type?.type === "TSUnionType" && type.types.some(isCallback)) ||
  (type?.type === "TSParenthesizedType" && isCallback(type.typeAnnotation));

export const noCallbackIntoTx = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "An exported function that takes a SqlClient must not also take a callback: the callback would run inside the caller's transaction.",
    },
  },
  create: (context) => {
    if (TRANSACTION_OWNERS.test(posixFilename(context.physicalFilename))) {
      return {};
    }
    const check = (fn: FunctionNode | undefined) => {
      if (fn === undefined) return;
      const types = fn.params.map(annotationOf);
      const callback = fn.params.find((_, index) => isCallback(types[index]));
      if (callback !== undefined && types.some(isSqlClient)) {
        context.report({
          node: callback,
          message:
            "This callback runs inside the caller's SQL transaction, where engine, host or hashing work stalls every commit. Pass the data it would compute instead, or decide outside the transaction.",
        });
      }
    };
    return {
      ExportNamedDeclaration(node) {
        const declaration = node.declaration;
        if (declaration?.type === "FunctionDeclaration") {
          check(declaration);
        } else if (declaration?.type === "VariableDeclaration") {
          for (const declarator of declaration.declarations) {
            check(exportedFunction(declarator.init));
          }
        }
      },
    };
  },
});
