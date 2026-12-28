import * as Inspectable from "effect/Inspectable";

interface Model<S> {
  readonly initial: Iterable<S>;
  readonly steps: (state: S) => Iterable<readonly [name: string, next: S]>;
  readonly rules?: Readonly<Record<string, (state: S) => boolean>>;
  readonly maxStates: number;
  /** Require every path to end within this many states, including the initial one. */
  readonly settleWithin?: number;
}

interface Node<S> {
  readonly state: S;
  readonly from?: Node<S>;
  readonly step: string;
  readonly depth: number;
  readonly edges: Array<readonly [string, Node<S>]>;
}

// Data equality ignores property order and object identity. Freeze shared subtrees once per search.
const stateKey = () => {
  const keys = new WeakMap<object, string>();
  const visiting = new Set<object>();
  const key = (value: unknown): string => {
    if (value === null) return "null";
    switch (typeof value) {
      case "string":
        return `s${value.length}:${value}`;
      case "bigint":
        return `${value}n`;
      case "boolean":
        return String(value);
      case "number": {
        if (!Number.isFinite(value)) throw new Error("Non-finite number in model state");
        return Object.is(value, -0) ? "-0" : String(value);
      }
      case "object":
        break;
      case "undefined":
      case "function":
      case "symbol":
        throw new Error(`Unsupported ${typeof value} in model state`);
    }
    const known = keys.get(value);
    if (known !== undefined) return known;
    if (visiting.has(value)) throw new Error("Circular model state");
    visiting.add(value);
    const array = Array.isArray(value);
    if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype))
      throw new Error("Model state must contain only plain records and arrays");
    const names = Object.keys(value);
    if (Reflect.ownKeys(value).length !== names.length + Number(array))
      throw new Error("Hidden fields in model state");
    if (array && (names.length !== value.length || names.some((name, i) => name !== String(i))))
      throw new Error("Expected a dense array in model state");
    Object.freeze(value);
    const fields = (array ? names : names.sort()).map((name) => {
      const field = Object.getOwnPropertyDescriptor(value, name);
      if (field === undefined || !("value" in field)) throw new Error("Accessor in model state");
      return array ? key(field.value) : `${key(name)}:${key(field.value)}`;
    });
    const result = array ? `[${fields.join(",")}]` : `{${fields.join(",")}}`;
    visiting.delete(value);
    keys.set(value, result);
    return result;
  };
  return key;
};

const trace = <S>(node: Node<S>) => {
  const lines: string[] = [];
  for (let at: Node<S> | undefined = node; at !== undefined; at = at.from)
    lines.push(`${at.step}: ${Inspectable.toStringUnknown(at.state, 0)}`);
  return lines.reverse().join("\n");
};

const checkDepth = (depth: number, limit: number | undefined, describe: () => string) => {
  if (limit !== undefined && depth > limit)
    throw new Error(`Did not settle within ${limit} states\n${describe()}`);
};

const checkConvergence = <S>(nodes: Iterable<Node<S>>, limit: number) => {
  const depths = new Map<Node<S>, number>();
  const path = new Map<Node<S>, string>();
  const visit = (node: Node<S>, step: string): void => {
    if (path.has(node)) {
      const loop = [...path.values()].slice([...path.keys()].indexOf(node) + 1);
      throw new Error(`Cycle: ${[...loop, step].join(" -> ")}\n${trace(node)}`);
    }
    const depth = path.size + 1;
    if ((depths.get(node) ?? 0) >= depth) return;
    path.set(node, step);
    checkDepth(depth, limit, () =>
      Array.from(path, ([at, name]) => `${name}: ${Inspectable.toStringUnknown(at.state, 0)}`).join(
        "\n",
      ),
    );
    depths.set(node, depth);
    for (const [name, next] of node.edges) visit(next, name);
    path.delete(node);
  };
  for (const node of nodes) if (node.from === undefined) visit(node, node.step);
};

const checkBounds = (maxStates: number, settleWithin?: number) => {
  if (!Number.isSafeInteger(maxStates) || maxStates < 1)
    throw new Error("Expected a positive state limit");
  if (settleWithin !== undefined && (!Number.isSafeInteger(settleWithin) || settleWithin < 1))
    throw new Error("Expected a positive convergence bound");
};

/** Breadth-first search of finite, immutable data. Steps must depend only on the supplied state.
 * Throws with a shortest path to a failed rule or step. The state limit fails the test on overflow. */
export const explore = <S>(model: Model<S>): number => {
  checkBounds(model.maxStates, model.settleWithin);
  const keyOf = stateKey();
  const found = new Map<string, Node<S>>();
  const rules = Object.entries(model.rules ?? {});
  const add = (state: S, step: string, from?: Node<S>) => {
    const key = keyOf(state);
    const known = found.get(key);
    if (known !== undefined) return known;
    if (found.size >= model.maxStates)
      throw new Error(`Exceeded ${model.maxStates} states at ${step}`);
    const node: Node<S> = {
      state,
      step,
      depth: (from?.depth ?? 0) + 1,
      edges: [],
      ...(from === undefined ? {} : { from }),
    };
    found.set(key, node);
    return node;
  };
  for (const state of model.initial) add(state, "initial");
  if (found.size === 0) throw new Error("No initial states");
  for (const node of found.values()) {
    checkDepth(node.depth, model.settleWithin, () => trace(node));
    try {
      for (const [name, holds] of rules) if (!holds(node.state)) throw new Error(name);
      for (const [name, state] of model.steps(node.state)) {
        const next = add(state, name, node);
        if (model.settleWithin !== undefined) node.edges.push([name, next]);
      }
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`${why}\n${trace(node)}`, { cause });
    }
  }
  if (model.settleWithin !== undefined) checkConvergence(found.values(), model.settleWithin);
  return found.size;
};
