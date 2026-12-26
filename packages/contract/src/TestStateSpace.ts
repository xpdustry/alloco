import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

interface StateSpace<S> {
  readonly initial: Iterable<S>;
  /** Asserts what must hold in `state`, then returns every state that can follow it. */
  readonly next: (state: S) => Iterable<S>;
  /** One line of a failing trace. */
  readonly describe: (state: S) => string;
  /** The most states a trace may hold: a longer one fails the search. */
  readonly maxDepth: number;
  /** Fails on any state that can follow itself. */
  readonly acyclic?: boolean;
}

interface Node<S> {
  readonly state: S;
  readonly depth: number;
  readonly from: Node<S> | undefined;
  readonly edges: Array<Node<S>>;
}

const encodeKey = Schema.encodeResult(
  Schema.fromJsonString(Schema.Unknown, {
    replacer: (_, value) =>
      typeof value === "bigint" ? `n${value}` : typeof value === "string" ? `s${value}` : value,
  }),
);

const traceOf = <S>(node: Node<S>): ReadonlyArray<Node<S>> => {
  const trace: Array<Node<S>> = [];
  for (let at: Node<S> | undefined = node; at !== undefined; at = at.from) trace.push(at);
  return trace.toReversed();
};

/**
 * Visits every state reachable from `initial`, breadth first, and returns how many there are. The
 * first failure is thrown as the `cause` of an error that shows the shortest trace to it. States
 * are plain JSON data, with bigints.
 */
export const explore = <S>(space: StateSpace<S>): number => {
  const found = new Map<string, Node<S>>();
  const lines = (nodes: ReadonlyArray<Node<S>>) =>
    Arr.join(
      Arr.map(nodes, (node) => space.describe(node.state)),
      "\n",
    );
  const add = (state: S, from?: Node<S>) => {
    const key = Result.getOrThrow(encodeKey(state));
    const known = found.get(key);
    if (known !== undefined) return known;
    const node: Node<S> = { state, depth: (from?.depth ?? 0) + 1, from, edges: [] };
    found.set(key, node);
    return node;
  };
  for (const state of space.initial) add(state);
  for (const node of found.values()) {
    try {
      if (node.depth > space.maxDepth) {
        throw new Error(`did not converge within ${space.maxDepth} states`);
      }
      for (const state of space.next(node.state)) node.edges.push(add(state, node));
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`${why}\n${lines(traceOf(node))}`, { cause });
    }
  }
  if (space.acyclic === true) refuseCycles(found.values(), lines);
  return found.size;
};

const refuseCycles = <S>(
  nodes: Iterable<Node<S>>,
  lines: (nodes: ReadonlyArray<Node<S>>) => string,
) => {
  const settled = new Set<Node<S>>();
  const visiting = new Set<Node<S>>();
  const visit = (node: Node<S>) => {
    if (settled.has(node)) return;
    if (visiting.has(node)) {
      const path = [...visiting];
      const loop = path.slice(path.indexOf(node));
      throw new Error(`cycle after\n${lines(traceOf(node))}\nthrough\n${lines([...loop, node])}`);
    }
    visiting.add(node);
    for (const edge of node.edges) visit(edge);
    visiting.delete(node);
    settled.add(node);
  };
  for (const node of nodes) visit(node);
};
