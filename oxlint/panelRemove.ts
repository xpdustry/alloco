import { defineRule, type ESTree } from "@oxlint/plugins";

import { contains, viewCall } from "./htmlBuilder.ts";

const REMOVES = /^\s*(?:Remove|Delete|Revoke|Withdraw|Unmount|Detach|Release|Disconnect)\b/u;

const CLOSE_REMOVES =
  "× closes, clears or unticks. Show what takes a row off its list with the trash icon.";

const iconIn = (child: ESTree.Node, icon: string) => {
  const view = viewCall(child);
  return (
    view?.name === "Icon" &&
    view.second !== undefined &&
    contains(view.second, (name) => name === icon)
  );
};

const messageFor = (
  shown: ReadonlyArray<ESTree.Node>,
  label: ESTree.Node | undefined,
): string | null => {
  const [only] = shown;
  if (
    shown.length === 1 &&
    only !== undefined &&
    iconIn(only, "close") &&
    label &&
    contains(label, (text) => REMOVES.test(text))
  )
    return CLOSE_REMOVES;
  return shown.some((child) => contains(child, (text) => REMOVES.test(text))) &&
    !shown.some((child) => iconIn(child, "trash"))
    ? 'Put Icon(h, "trash") before the word on a button that removes.'
    : null;
};

export const panelRemove = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Show every removal the same way: a bin, with a word only where it fits.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const view = viewCall(node);
        const children = view?.options.get("children");
        if (view?.name !== "Button" || children?.type !== "ArrayExpression") return;
        const shown = children.elements.flatMap((each) => (each === null ? [] : [each]));
        const message = messageFor(shown, view.options.get("label"));
        if (message !== null) context.report({ node, message });
      },
      ObjectExpression(node) {
        const valueOf = (key: string) =>
          node.properties.find(
            (part): part is ESTree.ObjectProperty =>
              part.type === "Property" && part.key.type === "Identifier" && part.key.name === key,
          )?.value;
        const label = valueOf("label");
        const icon = valueOf("icon");
        if (
          valueOf("value") !== undefined &&
          label !== undefined &&
          icon !== undefined &&
          contains(label, (text) => REMOVES.test(text)) &&
          !contains(icon, (name) => name === "trash")
        )
          context.report({ node: icon, message: 'Give a menu entry that removes icon: "trash".' });
        if (valueOf("onSelect") === undefined || label === undefined || valueOf("icon")) return;
        if (contains(label, (text) => REMOVES.test(text)))
          context.report({ node: label, message: 'Give a menu entry that removes icon: "trash".' });
      },
    };
  },
});
