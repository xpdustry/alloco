import { defineRule, type ESTree } from "@oxlint/plugins";

import { classesSetBy, contains, htmlTag, isWholeChain, rootOf, viewCall } from "./htmlBuilder.ts";

const TONE = /(?:^|\s)text-(?:warning|destructive)(?:-foreground)?(?=$|\s)/u;
const SENTENCE_END = /[.!?]\s+(?=\S)/gu;
const COMMAND =
  /\\?`|\b(?:alloco (?:backup|install|node|operation|recover|system|unit|update|volume) [a-z]|docker (?:exec|logs|ps|run|start|stop) |(?:chattr|chmod|chown|ctr|systemctl) )/u;

const TITLE_CHARS = 70;
const HINT_CHARS = 100;
const TONED_CHARS = 80;

const callsOf = (node: ESTree.Node): ReadonlyArray<ESTree.CallExpression> => {
  if (node.type === "MemberExpression") return callsOf(node.object);
  return node.type === "CallExpression" ? [...callsOf(node.callee), node] : [];
};

const isUnseen = (chain: ESTree.CallExpression) =>
  callsOf(chain).some((call) =>
    classesSetBy(call).some((look) => contains(look, (value) => /\bsr-only\b/u.test(value))),
  );

/** The words a view is written with. A value it fills in counts for one letter. */
const wordsOf = (node: ESTree.Node): string => {
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" ? node.value : "";
    case "TemplateLiteral":
      return node.quasis.map(({ value }) => value.cooked ?? "").join("x");
    case "ConditionalExpression": {
      const [yes, no] = [wordsOf(node.consequent), wordsOf(node.alternate)];
      return yes.length > no.length ? yes : no;
    }
    case "LogicalExpression":
      return wordsOf(node.right);
    case "ArrayExpression":
      return node.elements.map((each) => (each === null ? "" : wordsOf(each))).join("");
    case "CallExpression":
      return isUnseen(node) ? "" : childrenOf(node).map(wordsOf).join("");
    default:
      return "";
  }
};

const isChildren = ({ callee }: ESTree.CallExpression) =>
  callee.type === "MemberExpression" &&
  callee.property.type === "Identifier" &&
  callee.property.name === "children";

const childrenOf = (chain: ESTree.CallExpression): ReadonlyArray<ESTree.Node> =>
  callsOf(chain).flatMap((call) =>
    isChildren(call) || htmlTag(call.callee) !== null ? call.arguments : [],
  );

const hasCode = (node: ESTree.Node): boolean =>
  node.type === "CallExpression"
    ? rootOf(node) === "code" || childrenOf(node).some(hasCode)
    : node.type === "ArrayExpression" &&
      node.elements.some((each) => each !== null && hasCode(each));

const sentencesIn = (text: string) => (text.trim().match(SENTENCE_END)?.length ?? 0) + 1;

export const panelMessage = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep messages scannable: a title, two short sentences, one action." },
  },
  create(context) {
    const checkToned = (chain: ESTree.CallExpression) => {
      const toned = callsOf(chain).some((call) =>
        classesSetBy(call).some((look) => contains(look, (value) => TONE.test(value))),
      );
      if (!toned) return;
      const children = childrenOf(chain);
      const text = children.map(wordsOf).join("");
      if (text.length > TONED_CHARS || sentencesIn(text) > 1 || children.some(hasCode))
        context.report({
          node: chain,
          message:
            "A paragraph in a warning colour is hard to read. Use Callout: its icon and title carry the tone.",
        });
    };
    const checkCommand = (node: ESTree.Node, text: string) => {
      const at = text.search(COMMAND);
      if (at > 0 && /\s/u.test(text.slice(0, at)))
        context.report({
          node,
          message: "Put a command in CopyValue, on its own line, and not inside a sentence.",
        });
    };
    return {
      CallExpression(node) {
        if (isWholeChain(node) && rootOf(node.callee) !== null) checkToned(node);
        const view = viewCall(node);
        if (view === null) return;
        const title = view.name === "Callout" ? view.options.get("title") : undefined;
        if (title !== undefined && wordsOf(title).length > TITLE_CHARS)
          context.report({
            node: title,
            message: `A title says what happened in a few words, at most ${TITLE_CHARS} letters. Put the rest in children.`,
          });
        const hint = view.name === "InlineCallout" ? view.options.get("text") : undefined;
        if (hint === undefined) return;
        const text = wordsOf(hint);
        if (text.length > HINT_CHARS || sentencesIn(text) > 2)
          context.report({
            node: hint,
            message: `An inline hint has at most ${HINT_CHARS} letters. Use Callout, which has a title.`,
          });
      },
      Literal(node) {
        if (typeof node.value === "string") checkCommand(node, node.value);
      },
      TemplateLiteral(node) {
        checkCommand(node, wordsOf(node));
      },
    };
  },
});
