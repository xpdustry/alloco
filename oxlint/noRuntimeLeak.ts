import { defineRule, type ESTree } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

const INSIDE = /(?:^|\/)packages\/(?:runtime\/src\/engine|labs\/src\/containerd)\//u;

const CONTAINERD_MODULE = /(?:^#?|\/)engine\/containerd\//u;

const messageOf = (source: string) =>
  `${source} is part of the containerd engine. Use the Engine service, or engine/LiveEngine.ts for its layer.`;

export const noRuntimeLeak = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Only the engine and its labs import packages/runtime/src/engine/containerd/.",
    },
  },
  create: (context) => {
    if (INSIDE.test(posixFilename(context.physicalFilename))) return {};
    const check = (node: ESTree.Node, source: string) => {
      if (CONTAINERD_MODULE.test(source)) context.report({ node, message: messageOf(source) });
    };
    return {
      ImportDeclaration(node) {
        check(node, node.source.value);
      },
      ExportNamedDeclaration(node) {
        if (node.source !== null) check(node, node.source.value);
      },
      ExportAllDeclaration(node) {
        check(node, node.source.value);
      },
      ImportExpression(node) {
        const { source } = node;
        if (source.type === "Literal" && typeof source.value === "string") {
          check(node, source.value);
        }
      },
      TSImportType(node) {
        check(node, node.source.value);
      },
    };
  },
});
