import { defineRule, type ESTree } from "@oxlint/plugins";

import { partsOf } from "./noWidthKeyedTargetSize.ts";
import { stringsIn } from "./utils.ts";

/** Colours, shadows and opacity change in place, which reduced motion leaves alone. */
const IN_PLACE = /^(?:[a-z-]*color|colors|background|fill|stroke|opacity|box-shadow|shadow|none)$/u;
const TRANSITION = /^transition(?:-(?:\[(.+)\]|(.+)))?$/u;
/** The grace animations only fade, and a landed row only tints. */
const ANIMATION = /^animate-(?!none$|grace-(?:in|out)$|landed$)/u;

const familyOf = (utility: string) => {
  if (ANIMATION.test(utility)) return "animate";
  const match = TRANSITION.exec(utility);
  if (match === null) return null;
  const [, listed, named = "all"] = match;
  return (listed ?? named).split(",").every((each) => IN_PLACE.test(each)) ? null : "transition";
};

export const panelMotion = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Whatever moves holds still for people who ask for less motion." },
  },
  create(context) {
    const check = (node: ESTree.Node, texts: ReadonlyArray<string>) => {
      const tokens = texts
        .flatMap((text) => text.split(/\s+/u))
        .map((token) => {
          const variants = partsOf(token);
          return { utility: (variants.pop() ?? "").replaceAll("!", ""), variants };
        });
      const answered = (family: string) =>
        tokens.some(
          ({ utility, variants }) =>
            variants.includes("motion-reduce") &&
            (utility.startsWith(family) || utility === "duration-0" || utility === "hidden"),
        );
      for (const { utility, variants } of tokens) {
        const family = familyOf(utility);
        if (family === null || variants.includes("motion-safe") || answered(family)) continue;
        context.report({
          node,
          message: `\`${utility}\` moves for someone who asked for less motion. Write motion-safe:${utility}, or transition-colors or transition-opacity when nothing moves.`,
        });
      }
    };
    return {
      JSXAttribute(node) {
        if (node.name.type !== "JSXIdentifier" || !/classname$/iu.test(node.name.name)) return;
        if (node.value !== null) check(node.value, stringsIn(node.value));
      },
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "cva")
          check(node, stringsIn(node));
      },
      // const ROW = "flex transition-transform"
      VariableDeclarator(node) {
        if (node.init?.type === "Literal") check(node.init, stringsIn(node.init));
      },
    };
  },
});
