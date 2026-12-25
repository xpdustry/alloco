import type { ESTree } from "@oxlint/plugins";

type Call = ESTree.CallExpression;

const isHtml = (node: ESTree.Node | undefined) => node?.type === "Identifier" && node.name === "h";

const memberName = (node: ESTree.Node) =>
  node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier"
    ? node.property.name
    : null;

/** `h.button` gives `button`. */
export const htmlTag = (node: ESTree.Node) =>
  node.type === "MemberExpression" && isHtml(node.object) ? memberName(node) : null;

/** `h.div.class("p-2").attr("role", "tab")` from its first call to its last. */
const callsOf = (node: ESTree.Node): ReadonlyArray<Call> => {
  if (node.type === "MemberExpression") return callsOf(node.object);
  return node.type === "CallExpression" ? [...callsOf(node.callee), node] : [];
};

/** The tag or the view function a chain starts from, also inside a kit part such as `menu.trigger(h.button)`. */
export const rootOf = (node: ESTree.Node): string | null => {
  const tag = htmlTag(node);
  if (tag !== null) return tag;
  if (node.type === "MemberExpression") return rootOf(node.object);
  if (node.type !== "CallExpression") return null;
  if (node.callee.type === "Identifier") return node.callee.name;
  const [element] = node.arguments;
  return rootOf(node.callee) ?? (element === undefined ? null : rootOf(element));
};

export const isWholeChain = (node: Call) =>
  !(node.parent.type === "MemberExpression" && node.parent.object === node);

const keyOf = (property: ESTree.ObjectPropertyKind & { type: "Property" }) => {
  const { key } = property;
  if (key.type === "Identifier" && !property.computed) return key.name;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : null;
};

const entriesOf = (node: ESTree.Node | undefined): ReadonlyArray<[string, ESTree.Node]> =>
  node?.type === "ObjectExpression"
    ? node.properties.flatMap((property): ReadonlyArray<[string, ESTree.Node]> => {
        const key = property.type === "Property" ? keyOf(property) : null;
        return property.type === "Property" && key !== null ? [[key, property.value]] : [];
      })
    : [];

/** What this one call sets through `.attr(name, value)` or `.attrs({ name: value })`. */
export const attributesSetBy = (node: Call): ReadonlyMap<string, ESTree.Node> => {
  const [first, second] = node.arguments;
  switch (memberName(node.callee)) {
    case "attr":
      return new Map(
        first?.type === "Literal" && typeof first.value === "string" && second !== undefined
          ? [[first.value, second]]
          : [],
      );
    case "attrs":
      return new Map(entriesOf(first));
    default:
      return new Map();
  }
};

export const chainAttributes = (node: Call): ReadonlyMap<string, ESTree.Node> =>
  new Map(callsOf(node).flatMap((call) => [...attributesSetBy(call)]));

export const classesSetBy = (node: Call): ReadonlyArray<ESTree.Node> =>
  memberName(node.callee) === "class" ? node.arguments : [];

interface ViewCall {
  readonly name: string;
  readonly options: ReadonlyMap<string, ESTree.Node>;
  readonly spreads: boolean;
  readonly second: ESTree.Node | undefined;
}

const hasSpread = (node: ESTree.Node | undefined) =>
  node?.type === "ObjectExpression" &&
  node.properties.some((property) => property.type === "SpreadElement");

/** `Button(h, { size: "icon" })`, or a component such as `GatedButton(h, { props: { size: "icon" } })`. */
export const viewCall = (node: ESTree.Node): ViewCall | null => {
  if (node.type !== "CallExpression" || node.callee.type !== "Identifier") return null;
  const [html, second] = node.arguments;
  if (!isHtml(html)) return null;
  const options = new Map(entriesOf(second));
  const props = options.get("props");
  return {
    name: node.callee.name,
    options: new Map([...options, ...entriesOf(props)]),
    spreads: hasSpread(second) || hasSpread(props),
    second,
  };
};

export const contains = (node: ESTree.Node, matches: (value: string) => boolean): boolean => {
  const visit = (part: ESTree.Node) => contains(part, matches);
  switch (node.type) {
    case "CallExpression":
      return (
        node.callee.type === "Identifier" && node.callee.name === "cn" && node.arguments.some(visit)
      );
    case "ConditionalExpression":
      return visit(node.consequent) || visit(node.alternate);
    case "LogicalExpression":
      return visit(node.left) || visit(node.right);
    case "TemplateLiteral":
      return node.quasis.some((part) => matches(part.value.raw)) || node.expressions.some(visit);
    case "Literal":
      return typeof node.value === "string" && matches(node.value);
    default:
      return false;
  }
};
