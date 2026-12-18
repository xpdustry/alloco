import { defineRule, type ESTree } from "@oxlint/plugins";

type Loop = ESTree.WhileStatement | ESTree.ForStatement | ESTree.DoWhileStatement;

const isNode = (value: unknown): value is ESTree.Node =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const FUNCTIONS = new Set(["FunctionExpression", "FunctionDeclaration", "ArrowFunctionExpression"]);

/** Whether `node` yields, outside any function nested in it. */
const yields = (node: ESTree.Node): boolean => {
  if (node.type === "YieldExpression") return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    const children: ReadonlyArray<unknown> = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (isNode(child) && !FUNCTIONS.has(child.type) && yields(child)) return true;
    }
  }
  return false;
};

const isTrue = (test: ESTree.Expression | null) =>
  test === null || (test.type === "Literal" && test.value === true);

const memberOf = (node: ESTree.Node) =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.property.type === "Identifier"
    ? `${node.object.name}.${node.property.name}`
    : undefined;

const isText = (node: ESTree.Node | undefined) =>
  node !== undefined &&
  ((node.type === "Literal" && typeof node.value === "string") || node.type === "TemplateLiteral");

/** `Effect.fn("name")` or `Effect.fn("name", options)`: a function that runs in a span. */
const isNamedFn = (callee: ESTree.Node) =>
  callee.type === "CallExpression" &&
  memberOf(callee.callee) === "Effect.fn" &&
  isText(callee.arguments[0]);

const isWithSpan = (node: ESTree.Node) =>
  node.type === "CallExpression" && memberOf(node.callee) === "Effect.withSpan";

/** Whether the `Effect.gen(...)` call `gen` is put in a span right where it is written. */
const isSpanned = (gen: ESTree.CallExpression) => {
  const parent = gen.parent;
  if (isWithSpan(parent) && parent.type === "CallExpression" && parent.arguments[0] === gen) {
    return true;
  }
  if (
    parent.type !== "MemberExpression" ||
    parent.object !== gen ||
    parent.property.type !== "Identifier" ||
    parent.property.name !== "pipe"
  ) {
    return false;
  }
  const piped = parent.parent;
  return piped.type === "CallExpression" && piped.arguments.some(isWithSpan);
};

/** The span written around `loop`, if any: its generator's, or that of a generator it is in. */
const spanAround = (loop: Loop): ESTree.Node | undefined => {
  let current: ESTree.Node = loop;
  while (true) {
    let fn: ESTree.Node | null = current.parent;
    while (fn !== null && !FUNCTIONS.has(fn.type)) fn = fn.parent;
    if (fn === null || fn.type !== "FunctionExpression" || !fn.generator) return undefined;
    const call: ESTree.Node = fn.parent;
    if (call.type !== "CallExpression" || !call.arguments.includes(fn)) return undefined;
    if (isNamedFn(call.callee)) return call.callee;
    if (memberOf(call.callee) !== "Effect.gen") return undefined;
    if (isSpanned(call)) return call;
    current = call;
  }
};

/**
 * A span written around a loop that has no end of its own stays open as long as the loop runs,
 * and every pass joins its trace.
 *
 * Only a span written right around the loop is seen. An untraced loop awaited from inside a span
 * written elsewhere, a loop on a condition that never turns false, and a function that calls
 * itself are not: the trace budget cuts those traces, and the test suite's detector fails on them.
 */
export const noSpanAroundLoop = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "A loop with no end of its own is not written inside a span.",
    },
  },
  create: (context) => {
    const check = (loop: Loop) => {
      if (!isTrue(loop.test) || !yields(loop.body)) return;
      if (spanAround(loop) === undefined) return;
      context.report({
        node: loop,
        message:
          "This loop has no end of its own and is written inside a span, so every pass it makes joins one trace. Write the function with Effect.fnUntraced and give each pass its own span, or give the loop a condition if it ends.",
      });
    };
    return { WhileStatement: check, ForStatement: check, DoWhileStatement: check };
  },
});
