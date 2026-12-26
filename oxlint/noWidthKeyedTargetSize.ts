import { defineRule, type ESTree } from "@oxlint/plugins";

import { chainAttributes, classesSetBy, contains, rootOf, viewCall } from "./htmlBuilder.ts";

/** Elements and wrappers people press. Layout containers may still size themselves by width. */
const INTERACTIVE =
  /^(?:a|button|input|select|textarea|summary|label)$|(?:Button|Trigger|Item|Link|Input|Select|Checkbox|Toggle|Tab|Action|Menu|Value|Chip|ButtonShape)$/u;
/** Roles that make any element a control. */
const INTERACTIVE_ROLE =
  /^(?:button|link|tab|menuitem(?:checkbox|radio)?|option|checkbox|radio|switch|combobox|slider|treeitem)$/u;
const CONTROL_NAME =
  /button|trigger|item|link|input|select|checkbox|toggle|tab|action|menu|control/iu;
/** A descendant selector reaching into the controls inside, such as `[&_button]` or `[&_a]`. */
const REACHES_CONTROLS =
  /\[[^\]]*(?:[&_>~+]a(?![\w-])|button|input|select|textarea|copy-value|role=|data-slot=(?:input|select|button|dropdown-menu-item|tabs-list))/u;
/**
 * Viewport breakpoints, named or arbitrary, and the shell (`phone:`, `desk:`), which a
 * narrow window with a mouse shares with a phone. `@md` and `@max-md` follow a container, which is layout.
 */
const BREAKPOINT = /^(?:max-)?(?:sm|md|lg|xl|2xl)$|^(?:min|max)-\[[^\]]+\]$|^(?:phone|desk)$/u;
const TARGET_SIZE =
  /^!?-?(?:min-h|h|size|min-w|w)-(?!full$|auto$|fit$|min$|max$|screen$|px$|\d+\/\d+$)/u;
/** Widths past a fingertip are layout: `md:w-60` sizes a column, not a target. */
const PAST_A_FINGERTIP = /^!?-?(?:min-w|w)-(?:(?:\d+(?:\.\d+)?)|\[(\d+(?:\.\d+)?)(px|rem)\])$/u;
const layoutWidth = (utility: string) => {
  if (!/^!?-?(?:min-w|w)-/u.test(utility)) return false;
  const match = PAST_A_FINGERTIP.exec(utility);
  if (match === null) return true;
  const [, arbitrary, unit] = match;
  if (arbitrary === undefined) return Number(utility.replace(/^.*-/u, "")) > 11;
  return Number(arbitrary) > (unit === "px" ? 44 : 2.75);
};

/** Variants split on colons outside brackets: `max-md:[&_a:hover]:h-10`. */
export const partsOf = (token: string) => {
  const parts: Array<string> = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < token.length; index += 1) {
    const char = token[index];
    if (char === "[" || char === "(") depth += 1;
    else if (char === "]" || char === ")") depth -= 1;
    else if (char === ":" && depth === 0) {
      parts.push(token.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(token.slice(start));
  return parts;
};

/** `interactive` says whether the token's element is itself a control. */
const widthKeyed = (interactive: boolean) => (value: string) =>
  value.split(/\s+/u).some((token) => {
    const parts = partsOf(token);
    const utility = (parts.pop() ?? "").replace(/!$/u, "");
    // A laptop with a touchscreen beside its trackpad is a desktop.
    if (parts.some((part) => part.includes("any-pointer"))) return true;
    if (!parts.some((part) => BREAKPOINT.test(part))) return false;
    if (!TARGET_SIZE.test(utility) || layoutWidth(utility)) return false;
    const reach = parts.filter((part) => part.startsWith("[") || part.startsWith("*"));
    return reach.length === 0 ? interactive : reach.some((part) => REACHES_CONTROLS.test(part));
  });

const recipe = (node: ESTree.Node, matches: (value: string) => boolean): boolean => {
  const visit = (part: ESTree.Node | null) => part !== null && recipe(part, matches);
  switch (node.type) {
    case "CallExpression":
      return (
        node.callee.type === "Identifier" && node.callee.name === "cn" && node.arguments.some(visit)
      );
    case "ObjectExpression":
      return node.properties.some((part) => part.type === "Property" && visit(part.value));
    case "ArrayExpression":
      return node.elements.some(
        (part) => part !== null && part.type !== "SpreadElement" && visit(part),
      );
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      return visit(node.expression);
    default:
      return contains(node, matches);
  }
};

const MESSAGE =
  "A target's size follows a phone's touchscreen, not the width or a second pointer. Let the primitive size it, or use pointer-coarse: (paint) or touch-target (hit area). A layout-only exception needs a disable comment with its reason.";

export const noWidthKeyedTargetSize = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Size controls with pointer-coarse:, not the viewport: a narrow window can have a mouse.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const view = viewCall(node);
        const className = view?.options.get("className");
        if (
          view !== null &&
          className !== undefined &&
          contains(className, widthKeyed(INTERACTIVE.test(view.name)))
        )
          context.report({ node: className, message: MESSAGE });
        const classes = classesSetBy(node);
        if (classes.length === 0) return;
        let whole: ESTree.CallExpression = node;
        while (
          whole.parent.type === "MemberExpression" &&
          whole.parent.parent.type === "CallExpression"
        )
          whole = whole.parent.parent;
        const role = chainAttributes(whole).get("role");
        const interactive =
          INTERACTIVE.test(rootOf(node) ?? "") ||
          (role !== undefined && contains(role, (value) => INTERACTIVE_ROLE.test(value)));
        for (const each of classes)
          if (contains(each, widthKeyed(interactive)))
            context.report({ node: each, message: MESSAGE });
      },
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || node.init === null || node.init === undefined) return;
        if (!recipe(node.init, widthKeyed(CONTROL_NAME.test(node.id.name)))) return;
        context.report({ node: node.init, message: MESSAGE });
      },
    };
  },
});
