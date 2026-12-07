import { defineRule, type ESTree } from "@oxlint/plugins";

/** Pathname-based mode and owner operations (`chmod`, `lchown`, `chownSync`, etc.). */
const PATHNAME_SECURITY_OP = /^l?ch(?:mod|own)(?:Sync)?$/u;

/** Filesystem module identifiers imported by the host zone (`NodeFS`, `NodeFSP`, `fs`). */
const FILESYSTEM_MODULES = new Set(["NodeFS", "NodeFSP", "fs"]);

const name = (node: ESTree.Node): string | undefined => {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  return undefined;
};

const isFilesystemModule = (node: ESTree.Expression): boolean =>
  (node.type === "Identifier" && FILESYSTEM_MODULES.has(node.name)) ||
  (node.type === "MemberExpression" &&
    name(node) === "promises" &&
    node.object.type === "Identifier" &&
    FILESYSTEM_MODULES.has(node.object.name));

export const noPathnameFsSecurityOps = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "The host zone changes modes and owners through a pinned descriptor (fchmod/fchown), never by pathname.",
    },
  },
  create: (context) => ({
    CallExpression(node) {
      const callee = node.callee;
      if (
        callee.type === "MemberExpression" &&
        PATHNAME_SECURITY_OP.test(name(callee) ?? "") &&
        isFilesystemModule(callee.object)
      ) {
        context.report({
          node: callee,
          message:
            "A pathname chmod/chown follows whatever the path names by now, a swapped-in symlink included: open the entry O_NOFOLLOW and use fchmod/fchown on that descriptor.",
        });
      }
    },
  }),
});
