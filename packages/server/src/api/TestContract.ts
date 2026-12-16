/** The request fields documented in OpenAPI, including the streams served beside HttpApi. */
import { Api } from "@alloco/contract";
import { IdSuffix } from "@alloco/contract/pure";
import { OpenApi } from "effect/http-api";

const document = OpenApi.fromApi(Api);

/** The subset of JSON Schema needed to find ids and preconditions. */
interface Node {
  readonly $ref?: string;
  readonly anyOf?: ReadonlyArray<Node>;
  readonly oneOf?: ReadonlyArray<Node>;
  readonly allOf?: ReadonlyArray<Node>;
  readonly properties?: Readonly<Record<string, Node>>;
  readonly required?: ReadonlyArray<string>;
  readonly items?: Node;
  readonly pattern?: string;
}

const schemas: Readonly<Record<string, Node>> = document.components.schemas;

interface Field {
  readonly path: string;
  readonly required: boolean;
  readonly isId: boolean;
}

/** Keep each variant that declares a field. For example, a "keep" edit carries no revision. */
const fields = (
  node: Node | undefined,
  path: string,
  required: boolean,
  seen: ReadonlySet<string> = new Set(),
): ReadonlyArray<Field> => {
  if (node === undefined) return [];
  const name = node.$ref?.split("/").at(-1);
  if (name !== undefined) {
    if (seen.has(name)) return [];
    const nested = fields(schemas[name], path, required, new Set([...seen, name]));
    return /(?:Id|Scope)$/u.test(name) ? [{ path, required, isId: true }, ...nested] : nested;
  }
  const isId = node.pattern?.includes(IdSuffix.LONG_SUFFIX_PATTERN) === true;
  return [
    { path, required, isId },
    ...[...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])].flatMap((each) =>
      fields(each, path, required, seen),
    ),
    ...Object.entries(node.properties ?? {}).flatMap(([key, field]) =>
      fields(field, `${path}.${key}`, required && node.required?.includes(key) === true, seen),
    ),
    ...fields(node.items, `${path}[]`, required, seen),
  ];
};

type Entry = OpenApi.OpenAPISpecPathItem[keyof OpenApi.OpenAPISpecPathItem];

export const operations = Object.values(document.paths).flatMap((route) =>
  Object.entries(route).flatMap(([method, operation]: [string, Entry]) => {
    if (typeof operation !== "object" || !("operationId" in operation)) return [];
    const body = operation.requestBody;
    return [
      {
        id: operation.operationId,
        method,
        fields: [
          ...fields(body?.content["application/json"]?.schema, "body", body?.required === true),
          ...(operation.parameters ?? []).flatMap((p) =>
            fields(p.schema, `${p.in}.${p.name}`, p.required),
          ),
        ],
      },
    ];
  }),
);
