import { defineRule } from "@oxlint/plugins";

import { pascalCase } from "./pascalCase.ts";

/**
 * Import specifiers exempted from namespace imports: local/workspace modules (`.`, `#`, `@alloco/`),
 * Effect and Node (covered by their own rules), and DSLs that read better named (vitest, oxlint).
 */
const SKIPPED =
  /^(?:[.#]|node:|@alloco\/|effect(?:\/|$)|@effect\/|(?:vitest|oxlint\/plugins-dev|@oxlint\/plugins)(?:\/|$))/u;

export const namespaceLibraryImports = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Import each library as one namespace, named for its package." },
  },
  create: (context) => ({
    ImportDeclaration(node) {
      const source = node.source.value;
      const expected = pascalCase(source);
      const [only, ...others] = node.specifiers;
      const isNamespace =
        only?.type === "ImportNamespaceSpecifier" &&
        others.length === 0 &&
        only.local.name === expected;
      if (SKIPPED.test(source) || only === undefined || isNamespace) {
        return;
      }
      context.report({ node, message: `Import ${source} as \`import * as ${expected}\`.` });
    },
  }),
});
