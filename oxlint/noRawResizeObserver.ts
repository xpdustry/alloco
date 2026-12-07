// Adapted from github.com/pingdotgg/t3code/blob/470ca63499/oxlint-plugin-t3code/rules/no-raw-resize-observer.ts (MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"]);

function isResizeObserverConstructor(node: ESTree.Node): boolean {
  if (node.type === "Identifier") return node.name === "ResizeObserver";
  if (node.type !== "MemberExpression" || node.object.type !== "Identifier") return false;
  if (!GLOBAL_OBJECTS.has(node.object.name)) return false;
  const { property } = node;
  if (!node.computed && property.type === "Identifier") return property.name === "ResizeObserver";
  return property.type === "Literal" && property.value === "ResizeObserver";
}

export const noRawResizeObserver = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow constructing ResizeObserver directly in panel code; use one shared resize hook.",
    },
  },
  create(context) {
    return {
      NewExpression(node) {
        if (!isResizeObserverConstructor(node.callee)) return;
        context.report({
          node: node.callee,
          message:
            "Read element sizes through one shared resize hook that applies the size before paint (useLayoutEffect or useSyncExternalStore), not a raw ResizeObserver. React commits state set in a raw ResizeObserver callback after the paint, so layout derived from the observed size lands one frame late.",
        });
      },
    };
  },
});
