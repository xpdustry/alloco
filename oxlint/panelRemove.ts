import { defineRule, type ESTree } from "@oxlint/plugins";

import { attribute, contains } from "./panelButton.ts";

const REMOVES = /^\s*(?:Remove|Delete|Revoke|Withdraw|Unmount|Detach|Release|Disconnect)\b/u;

const isIcon = (child: ESTree.Node, icon: string) =>
  child.type === "JSXElement" &&
  child.openingElement.name.type === "JSXIdentifier" &&
  child.openingElement.name.name === "Icon" &&
  contains(attribute(child.openingElement, "name")?.value ?? child, (name) => name === icon);

/** The words and elements a button shows, without the blank text between them. */
const shownIn = (button: ESTree.JSXElement) =>
  button.children.filter((child) => child.type !== "JSXText" || child.value.trim() !== "");

/** The first words a button shows, plain or in an element of their own. */
const wordsOf = (node: ESTree.Node): string => {
  if (node.type === "JSXText") return node.value;
  return node.type === "JSXElement" ? shownIn(node).map(wordsOf).join(" ") : "";
};

const messageFor = (button: ESTree.JSXElement) => {
  const shown = shownIn(button);
  const [only] = shown;
  const label = attribute(button.openingElement, "aria-label")?.value;
  if (shown.length === 1 && only !== undefined && isIcon(only, "trash"))
    return "A bin on its own is a RemoveButton, which names it on hover and ends the row.";
  if (
    shown.length === 1 &&
    only !== undefined &&
    isIcon(only, "close") &&
    label &&
    contains(label, (text) => REMOVES.test(text))
  )
    return "× closes, clears or unticks. What takes a row off its list is a RemoveButton.";
  if (
    shown.some((child) => REMOVES.test(wordsOf(child))) &&
    !shown.some((child) => isIcon(child, "trash"))
  )
    return 'In a row this is a RemoveButton. Elsewhere put <Icon name="trash" /> before the word.';
  return null;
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
      JSXElement(node) {
        const { name } = node.openingElement;
        if (name.type !== "JSXIdentifier" || !["Button", "GatedButton"].includes(name.name)) return;
        const message = messageFor(node);
        if (message !== null) context.report({ node: node.openingElement, message });
      },
      ObjectExpression(node) {
        const valueOf = (key: string) =>
          node.properties.find(
            (part): part is ESTree.ObjectProperty =>
              part.type === "Property" && part.key.type === "Identifier" && part.key.name === key,
          )?.value;
        const label = valueOf("label");
        if (valueOf("onSelect") === undefined || label === undefined || valueOf("icon")) return;
        if (contains(label, (text) => REMOVES.test(text)))
          context.report({ node: label, message: 'Give a menu entry that removes icon: "trash".' });
      },
    };
  },
});
