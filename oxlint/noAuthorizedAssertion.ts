import { defineRule, type ESTree, type Visitor } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

const ASSERTIONS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSNonNullExpression",
]);

/** Only `Authorizer` mints authorization proofs; all other modules receive them via `Authorizer.run`. */
const AUTHORIZER = /(?:^|\/)access\/Authorizer\.ts$/u;

const isNode = (value: unknown): value is { readonly type: string } =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const namesAuthorized = (node: unknown): boolean => {
  if (Array.isArray(node)) {
    return node.some(namesAuthorized);
  }
  if (typeof node !== "object" || node === null) {
    return false;
  }
  if (isNode(node) && node.type === "Identifier" && "name" in node && node.name === "Authorized") {
    return true;
  }
  return Object.entries(node).some(([key, child]) => key !== "parent" && namesAuthorized(child));
};

const hasAny = (node: unknown): boolean =>
  Array.isArray(node)
    ? node.some(hasAny)
    : isNode(node) &&
      (node.type === "TSAnyKeyword" ||
        Object.entries(node).some(([key, child]) => key !== "parent" && hasAny(child)));

const message = (form: string) =>
  `${form} spells Authorized: proofs come from Authorizer.run only. This rule sees that spelling and nothing else; an alias or an untyped value passes it.`;

export const noAuthorizedAssertion = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "An `as`, `satisfies`, `<T>`, `!`, `declare` or `any` that spells `Authorized` outside access/Authorizer.ts.",
    },
  },
  create: (context): Visitor => {
    if (AUTHORIZER.test(posixFilename(context.physicalFilename))) {
      return {};
    }
    const declared = (
      node:
        | ESTree.Class
        | ESTree.Function
        | ESTree.TSGlobalDeclaration
        | ESTree.TSModuleDeclaration
        | ESTree.VariableDeclaration,
    ) => {
      if (node.declare && namesAuthorized(node)) {
        context.report({ node, message: message("A declaration") });
      }
    };
    return {
      TSAsExpression(node) {
        if (namesAuthorized(node.typeAnnotation)) {
          context.report({ node, message: message("An `as`") });
        }
      },
      TSTypeAssertion(node) {
        if (namesAuthorized(node.typeAnnotation)) {
          context.report({ node, message: message("An assertion") });
        }
      },
      TSSatisfiesExpression(node) {
        if (namesAuthorized(node.typeAnnotation)) {
          context.report({ node, message: message("A `satisfies`") });
        }
      },
      TSNonNullExpression(node) {
        if (namesAuthorized(node.expression)) {
          context.report({ node, message: message("A `!`") });
        }
      },
      TSTypeReference(node) {
        if (namesAuthorized(node.typeName) && hasAny(node.typeArguments)) {
          context.report({ node, message: message("An `any`") });
        }
      },
      VariableDeclarator(node) {
        if (!namesAuthorized(node.id)) {
          return;
        }
        if (node.definite) {
          context.report({ node, message: message("A definite `!:`") });
        } else if (isNode(node.init) && ASSERTIONS.has(node.init.type)) {
          context.report({ node, message: message("An assertion into a binding") });
        }
      },
      PropertyDefinition(node) {
        if (!namesAuthorized(node.typeAnnotation)) {
          return;
        }
        if (node.definite || node.declare) {
          context.report({ node, message: message("A field without a value") });
        } else if (isNode(node.value) && ASSERTIONS.has(node.value.type)) {
          context.report({ node, message: message("An assertion into a field") });
        }
      },
      VariableDeclaration: declared,
      TSDeclareFunction: declared,
      ClassDeclaration: declared,
      TSModuleDeclaration: declared,
    };
  },
});
