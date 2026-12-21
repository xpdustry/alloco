import { defineRule, type ESTree } from "@oxlint/plugins";

export const attribute = (node: ESTree.JSXOpeningElement, name: string) =>
  node.attributes.find(
    (part): part is ESTree.JSXAttribute =>
      part.type === "JSXAttribute" && part.name.type === "JSXIdentifier" && part.name.name === name,
  );

/** Inspect the static branches of JSX props. Runtime spreads are covered by the browser checks. */
export const contains = (node: ESTree.Node, matches: (value: string) => boolean): boolean => {
  const visit = (part: ESTree.Node) => contains(part, matches);
  switch (node.type) {
    case "JSXExpressionContainer":
      return visit(node.expression);
    case "CallExpression":
      return (
        node.callee.type === "Identifier" && node.callee.name === "cn" && node.arguments.some(visit)
      );
    case "ConditionalExpression":
      return visit(node.consequent) || visit(node.alternate);
    case "LogicalExpression":
      return visit(node.left) || visit(node.right);
    case "TemplateLiteral":
      return node.quasis.some((part) => matches(part.value.raw)) || node.expressions.some(visit);
    case "Literal":
      return typeof node.value === "string" && matches(node.value);
    default:
      return false;
  }
};

const overridesHeight = (value: string) =>
  value
    .split(/\s+/u)
    .some(
      (token) =>
        !/(?:^|:)(?:\*{1,2}:|\[(?:&|>))/u.test(token) &&
        /(?:^|:)!?(?:(?:min-|max-)?h|size)-/u.test(token),
    );

/** `h-auto` hands the height to the content, so a floor under it is layout. */
const fitsContent = (value: string) => /(?:^|\s)h-auto(?:\s|$)/u.test(value);

const padsItself = (value: string) => /(?:^|[\s:])!?p[xytrblse]?-/u.test(value);

export const panelButton = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Require named icon buttons and preserve shared control sizes." },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier") return;
        const name = node.name.name;
        if (["QuickFilter", "ViewPicker", "PaneBar"].includes(name)) {
          const classes = attribute(node, "className")?.value;
          if (
            classes &&
            contains(classes, (value) => /(?:^|[\s:])!?(?:(?:min-|max-)?h|size)-/u.test(value))
          ) {
            context.report({
              node: classes,
              message: `${name} owns its height and nested controls. Pass layout classes only.`,
            });
          }
          if (name === "PaneBar" && classes && contains(classes, padsItself)) {
            context.report({
              node: classes,
              message:
                "PaneBar keeps its outer controls as far from the sides as from the top, on every pane. Remove the local padding.",
            });
          }
          return;
        }
        if (!["Button", "GatedButton"].includes(name)) return;
        const size = attribute(node, "size")?.value;
        const classes = attribute(node, "className")?.value;
        const sized = size && contains(size, (value) => value.startsWith("toolbar"));
        if (
          !sized &&
          classes &&
          contains(classes, overridesHeight) &&
          !contains(classes, fitsContent)
        ) {
          context.report({
            node: classes,
            message:
              "A button's size already answers a mouse and a finger. Pick one of its sizes and remove the local height.",
          });
        }
        if (!size) return;
        if (
          contains(size, (value) => value.startsWith("icon") || value === "toolbar-icon") &&
          !attribute(node, "aria-label") &&
          !attribute(node, "aria-labelledby") &&
          !node.attributes.some((part) => part.type === "JSXSpreadAttribute")
        ) {
          context.report({
            node: size,
            message:
              "Name icon buttons with aria-label or aria-labelledby so the action is available without a tooltip.",
          });
        }
        if (sized && classes && contains(classes, overridesHeight)) {
          context.report({
            node: classes,
            message:
              "Toolbar controls own their height and hit area. Remove the local height or size override.",
          });
        }
      },
    };
  },
});
