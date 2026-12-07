import { defineRule } from "@oxlint/plugins";

const OCTAL = /^0[oO]/u;

export const noRawFileMode = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Permission bits are built with FileMode.of, dirOf or tmpfsOf from named slots, never written as raw octal.",
    },
  },
  create: (context) => ({
    Literal(node) {
      if (typeof node.value === "number" && OCTAL.test(node.raw ?? "")) {
        context.report({
          node,
          message: `Build ${node.raw} with FileMode.of, FileMode.dirOf or FileMode.tmpfsOf (or test it with FileMode.isPrivate): a raw octal hides which class gets which bit.`,
        });
      }
    },
  }),
});
