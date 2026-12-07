import { defineRule } from "@oxlint/plugins";

const EFFECT_MODULE_SUBPATH = /^(?:effect|@effect\/[\w-]+)\/(?<module>[A-Z]\w*)$/u;

const NAMED_IMPORTS_ALLOWED = new Set(["effect/Function"]);

export const namespaceEffectImports = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Import each Effect module as one namespace." },
  },
  create: (context) => ({
    ImportDeclaration(node) {
      const source = node.source.value;
      const module = EFFECT_MODULE_SUBPATH.exec(source)?.groups?.["module"];
      if (module === undefined || NAMED_IMPORTS_ALLOWED.has(source)) {
        return;
      }
      const [only, ...others] = node.specifiers;
      if (only?.type === "ImportNamespaceSpecifier" && others.length === 0) {
        return;
      }
      context.report({ node, message: `Import ${source} as \`import * as ${module}\`.` });
    },
  }),
});
