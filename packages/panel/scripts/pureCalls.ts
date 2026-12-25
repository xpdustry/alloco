import type { Plugin } from "vite";

interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value && "start" in value;

const eagerCalls = (node: Node, calls: Array<Node>) => {
  if (node.type.endsWith("FunctionExpression") || node.type.endsWith("FunctionDeclaration")) return;
  if (node.type === "CallExpression") calls.push(node);
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) eagerCalls(child, calls);
  }
};

const annotate = (code: string, calls: ReadonlyArray<Node>) => {
  const marks = calls.flatMap(({ start, end }) => [
    { at: start, size: end - start, text: "(/*@__PURE__*/ " },
    { at: end, size: start - end, text: ")" },
  ]);
  const ordered = marks.toSorted((a, b) => a.at - b.at || b.size - a.size);
  let from = 0;
  const pieces = ordered.map(({ at, text }) => {
    const piece = code.slice(from, at) + text;
    from = at;
    return piece;
  });
  return pieces.join("") + code.slice(from);
};

/**
 * Lets the bundler drop what no screen uses from modules that only declare values. A bundler keeps
 * every call it cannot prove pure, such as `Schema.Struct({ … })`.
 */
export const pureCalls = (modules: RegExp): Plugin => ({
  name: "alloco:pure-calls",
  apply: "build",
  transform: {
    filter: { id: modules },
    handler(code) {
      const calls: Array<Node> = [];
      eagerCalls(this.parse(code, { lang: "ts" }), calls);
      return { code: annotate(code, calls), map: null };
    },
  },
});
