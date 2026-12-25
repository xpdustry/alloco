import { defineRule, type ESTree } from "@oxlint/plugins";

import { contains, viewCall } from "./htmlBuilder.ts";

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
    const checkBar = (classes: ESTree.Node | undefined) => {
      if (!classes) return;
      if (contains(classes, (value) => /(?:^|[\s:])!?(?:(?:min-|max-)?h|size)-/u.test(value)))
        context.report({
          node: classes,
          message: "PaneBar owns its height and nested controls. Pass layout classes only.",
        });
      if (contains(classes, padsItself))
        context.report({
          node: classes,
          message:
            "PaneBar keeps its outer controls as far from the sides as from the top, on every pane. Remove the local padding.",
        });
    };
    const checkButton = (
      size: ESTree.Node | undefined,
      classes: ESTree.Node | undefined,
      named: boolean,
    ) => {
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
        !named
      ) {
        context.report({
          node: size,
          message:
            "Name icon buttons with label in Button's options so the action is available without a tooltip.",
        });
      }
      if (sized && classes && contains(classes, overridesHeight)) {
        context.report({
          node: classes,
          message:
            "Toolbar controls own their height and hit area. Remove the local height or size override.",
        });
      }
    };
    return {
      CallExpression(node) {
        const view = viewCall(node);
        if (view === null) return;
        const { name, options, spreads, second } = view;
        if (name === "PaneBar") checkBar(second);
        if (name === "Button" || name === "GatedButton")
          checkButton(
            options.get("size"),
            options.get("className"),
            spreads || options.has("label"),
          );
      },
    };
  },
});
