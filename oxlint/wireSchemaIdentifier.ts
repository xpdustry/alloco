import { defineRule, type ESTree } from "@oxlint/plugins";

/** Returns the root identifier of a schema chain (`Schema.Struct(...).annotate(...)` → `Schema`). */
const rootIdentifier = (node: ESTree.Node): string | undefined => {
  let current = node;
  while (current.type === "CallExpression" || current.type === "MemberExpression") {
    current = current.type === "CallExpression" ? current.callee : current.object;
  }
  return current.type === "Identifier" ? current.name : undefined;
};

const isIdentifierKey = (key: ESTree.Expression | ESTree.PrivateIdentifier): boolean =>
  (key.type === "Identifier" && key.name === "identifier") ||
  (key.type === "Literal" && key.value === "identifier");

const identifierOf = (options: ESTree.Node | undefined): string | undefined => {
  if (options?.type !== "ObjectExpression") return undefined;
  for (const property of options.properties) {
    if (
      property.type === "Property" &&
      !property.computed &&
      isIdentifierKey(property.key) &&
      property.value.type === "Literal" &&
      typeof property.value.value === "string"
    ) {
      return property.value.value;
    }
  }
  return undefined;
};

const memberProperty = (callee: ESTree.Node): string | undefined =>
  callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier"
    ? callee.property.name
    : undefined;

const isSchemaAnnotate = (callee: ESTree.Node): boolean =>
  callee.type === "MemberExpression" &&
  !callee.computed &&
  callee.object.type === "Identifier" &&
  callee.object.name === "Schema" &&
  callee.property.type === "Identifier" &&
  (callee.property.name === "annotate" || callee.property.name === "annotations");

/** Walks only the outer `.annotate(...)` / `.pipe(..., Schema.annotate(...))` chain so nested field annotations do not count. */
const chainIdentifier = (node: ESTree.Node): string | undefined => {
  let current = node;
  while (current.type === "CallExpression" || current.type === "MemberExpression") {
    if (current.type === "CallExpression") {
      const prop = memberProperty(current.callee);
      if (prop === "annotate" || prop === "annotations") {
        const found = identifierOf(current.arguments[0]);
        if (found !== undefined) return found;
      } else if (prop === "pipe") {
        for (const argument of current.arguments) {
          if (argument.type === "CallExpression" && isSchemaAnnotate(argument.callee)) {
            const found = identifierOf(argument.arguments[0]);
            if (found !== undefined) return found;
          }
        }
      }
      current = current.callee;
    } else {
      current = current.object;
    }
  }
  return undefined;
};

export const wireSchemaIdentifier = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Every exported contract schema carries `.annotate({ identifier })` equal to its export name, so OpenAPI emits a named $ref.",
    },
  },
  create: (context) => ({
    ExportNamedDeclaration(node) {
      if (node.declaration?.type !== "VariableDeclaration") return;
      for (const declarator of node.declaration.declarations) {
        if (declarator.id.type !== "Identifier" || declarator.init === null) continue;
        if (rootIdentifier(declarator.init) !== "Schema") continue;
        const name = declarator.id.name;
        const identifier = chainIdentifier(declarator.init);
        if (identifier === name) continue;
        context.report({
          node: declarator,
          message:
            identifier === undefined
              ? `Annotate ${name} with \`.annotate({ identifier: "${name}" })\`: unnamed wire schemas inline into every OpenAPI operation.`
              : `${name}'s identifier is "${identifier}"; name it "${name}" so the OpenAPI $ref matches the export.`,
        });
      }
    },
  }),
});
