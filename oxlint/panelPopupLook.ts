import { defineRule, type ESTree } from "@oxlint/plugins";

const POSITIONERS = new Set(["INFO_POSITIONER", "TOOLTIP.positioner"]);

const POSITIONER =
  "Draw a popup's positioner with `INFO_POSITIONER` or `TOOLTIP.positioner` and no other class. The kit places it in a portal that is 0px wide, and only the shared positioner keeps the popup at its natural width.";
const POPUP =
  "Start a popup's classes with an `INFO_POPUP` look or `TOOLTIP.popup`, so it shares the panel's width, wrapping and motion.";

const propertyOf = (node: ESTree.Node) =>
  node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier"
    ? node.property.name
    : null;

/** `TOOLTIP.popup` gives `TOOLTIP.popup`, `INFO_POPUP[look]` gives `INFO_POPUP.*`, `cn(A, B)` gives A's. */
const lookOf = (node: ESTree.Node | undefined): string | null => {
  if (node === undefined) return null;
  if (node.type === "Identifier") return node.name;
  if (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "cn"
  ) {
    return lookOf(node.arguments[0]);
  }
  if (node.type !== "MemberExpression" || node.object.type !== "Identifier") return null;
  if (node.computed) return `${node.object.name}.*`;
  const property = propertyOf(node);
  return property === null ? null : `${node.object.name}.${property}`;
};

/** The arguments of the `.class(...)` call in `h.div.class(A, B).attr(...)`. */
const classesOf = (node: ESTree.Node): ReadonlyArray<ESTree.Node> => {
  for (let at = node; at.type === "CallExpression";) {
    if (at.callee.type !== "MemberExpression") return [];
    if (propertyOf(at.callee) === "class") return at.arguments;
    at = at.callee.object;
  }
  return [];
};

export const panelPopupLook = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Draw tooltips and popovers with the shared popup look." },
  },
  create(context) {
    return {
      CallExpression(node) {
        const part = propertyOf(node.callee);
        const [element] = node.arguments;
        if ((part !== "positioner" && part !== "popup") || element === undefined) return;
        const classes = classesOf(element);
        const look = lookOf(classes[0]);
        if (part === "positioner" && !(classes.length === 1 && POSITIONERS.has(look ?? ""))) {
          context.report({ node: element, message: POSITIONER });
        }
        if (
          part === "popup" &&
          !(look === "TOOLTIP.popup" || look?.startsWith("INFO_POPUP.") === true)
        ) {
          context.report({ node: element, message: POPUP });
        }
      },
    };
  },
});
