import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";

import { classesSetBy, contains, htmlTag, isWholeChain, rootOf, viewCall } from "./htmlBuilder.ts";
import { resolveVariable } from "./utils.ts";

const TONE = /(?:^|\s)text-(?:warning|destructive|attention)(?:-foreground)?(?=$|\s)/u;
/** The next sentence starts with a capital letter, which leaves out "e.g. example.com". */
const SENTENCE_END = /[.!?]\s+(?=\p{Lu})/gu;
/** A command with what it acts on. The name of a program alone is a word like any other. */
const COMMAND =
  /\b(?:alloco (?:backup|install|node|operation|recover|system|unit|update|volume) [a-z]|docker (?:exec|logs|ps|run|start|stop) |ctr -n |chattr [-+]|chmod [-+0-7augo]+[ =rwxX])/u;
const TONED_CHARS = 80;

const callsOf = (node: ESTree.Node): ReadonlyArray<ESTree.CallExpression> => {
  if (node.type === "MemberExpression") return callsOf(node.object);
  return node.type === "CallExpression" ? [...callsOf(node.callee), node] : [];
};

const isUnseen = (chain: ESTree.CallExpression) =>
  callsOf(chain).some((call) =>
    classesSetBy(call).some((look) => contains(look, (value) => /\bsr-only\b/u.test(value))),
  );

const isChildren = ({ callee }: ESTree.CallExpression) =>
  callee.type === "MemberExpression" &&
  callee.property.type === "Identifier" &&
  callee.property.name === "children";

const childrenOf = (chain: ESTree.CallExpression): ReadonlyArray<ESTree.Node> =>
  callsOf(chain).flatMap((call) =>
    isChildren(call) || htmlTag(call.callee) !== null ? call.arguments : [],
  );

/** What `const NAME = …` gives a name, one step back. */
const valueOf = (source: SourceCode, node: ESTree.Node): ESTree.Node => {
  if (node.type !== "Identifier") return node;
  const definition = resolveVariable(source, node)?.defs[0]?.node;
  return definition?.type === "VariableDeclarator" && definition.init !== null
    ? definition.init
    : node;
};

const isJoined = (node: ESTree.Node) => node.type === "BinaryExpression" && node.operator === "+";

export const panelMessage = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep messages scannable: a title, two short sentences, one action." },
  },
  create(context) {
    const { sourceCode } = context;

    /** The words of a view as it is written. A value it fills in counts for one letter. */
    const wordsOf = (written: ESTree.Node): string => {
      const node = valueOf(sourceCode, written);
      switch (node.type) {
        case "Literal":
          return typeof node.value === "string" ? node.value : "";
        case "TemplateLiteral":
          return node.quasis.map(({ value }) => value.cooked ?? "").join("x");
        case "BinaryExpression":
          return isJoined(node) ? `${wordsOf(node.left)}${wordsOf(node.right)}` : "";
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

    /** A command in `h.code`, which stands in the middle of a sentence. */
    const hasCommand = (written: ESTree.Node): boolean => {
      const node = valueOf(sourceCode, written);
      if (node.type === "ArrayExpression")
        return node.elements.some((each) => each !== null && hasCommand(each));
      if (node.type !== "CallExpression") return false;
      return rootOf(node) === "code"
        ? COMMAND.test(wordsOf(node))
        : childrenOf(node).some(hasCommand);
    };

    const report = (node: ESTree.Node) =>
      context.report({
        node,
        message: "Put a command in CopyValue, on its own line, and not inside a sentence.",
      });

    const checkCommand = (node: ESTree.Node) => {
      const text = wordsOf(node);
      const at = text.search(COMMAND);
      if (hasCommand(node) || (at > 0 && /\p{L}\s/u.test(text.slice(0, at)))) report(node);
    };

    const checkToned = (chain: ESTree.CallExpression) => {
      const isToned = callsOf(chain)
        .flatMap(classesSetBy)
        .some((look) => contains(valueOf(sourceCode, look), (value) => TONE.test(value)));
      if (!isToned) return;
      const children = childrenOf(chain);
      const text = children.map(wordsOf).join("").trim();
      if (
        text.length > TONED_CHARS ||
        text.search(SENTENCE_END) !== -1 ||
        children.some(hasCommand)
      )
        context.report({
          node: chain,
          message:
            "A paragraph in a warning colour is hard to read. Use Callout: its icon and title carry the tone.",
        });
    };

    return {
      CallExpression(node) {
        const view = viewCall(node);
        const body = view?.name === "Callout" ? view.options.get("children") : undefined;
        if (body !== undefined) checkCommand(body);
        const hint = view?.name === "InlineCallout" ? view.options.get("text") : undefined;
        if (hint !== undefined) checkCommand(hint);
        if (!isWholeChain(node) || rootOf(node.callee) === null) return;
        checkToned(node);
        if (view === null && htmlTag(callsOf(node)[0]?.callee ?? node) !== null)
          childrenOf(node).forEach((child) => {
            if (child.type !== "CallExpression") checkCommand(child);
          });
      },
    };
  },
});
