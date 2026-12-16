/** Shared scalar wire schemas, each named once so OpenAPI emits a single `$ref`. */
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";

export const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
  identifier: "Revision",
  description: "Bumped by every change; send it back to refuse a change to a stale copy.",
});

export const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })).annotate({
  identifier: "Port",
});

export const Name = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(64)).annotate({
  identifier: "Name",
});

export const OctalFileMode = Schema.String.check(Schema.isPattern(/^0[0-7]{3}$/u)).annotate({
  identifier: "OctalFileMode",
  description: 'Permission bits as a quoted four-digit octal string, such as `"0644"`.',
});

const oneOf = (choices: ReadonlyArray<string>) =>
  choices.length <= 1
    ? (choices[0] ?? "")
    : `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}`;

/** The values a schema of literals takes, quoted as they are sent. */
const literalsOf = (ast: SchemaAST.AST): ReadonlyArray<string> | undefined => {
  if (ast._tag === "Literal") {
    return [typeof ast.literal === "string" ? `"${ast.literal}"` : String(ast.literal)];
  }
  if (ast._tag !== "Union") return undefined;
  const members = ast.types.map(literalsOf);
  return members.every((member) => member !== undefined) ? [...new Set(members.flat())] : undefined;
};

/** `an object whose "op" is …`: the key whose literal tells a union's objects apart. */
const discriminatedBy = (ast: SchemaAST.AST): string | undefined => {
  if (ast._tag !== "Union") return undefined;
  const members = ast.types.flatMap((member) => (member._tag === "Objects" ? [member] : []));
  if (members.length !== ast.types.length || members.length === 0) return undefined;
  for (const { name } of members[0]?.propertySignatures ?? []) {
    const values = members.map((member) => {
      const property = member.propertySignatures.find((signature) => signature.name === name);
      return property === undefined ? undefined : literalsOf(property.type);
    });
    const all = values.flatMap((value) => value ?? []);
    if (values.every((value) => value !== undefined) && new Set(all).size === all.length) {
      return `an object whose "${String(name)}" is ${oneOf(all)}`;
    }
  }
  return undefined;
};

/**
 * `schema` refused as `Expected "tcp" or "udp"` where its `identifier`, kept for OpenAPI, would say
 * only `Expected Protocol`: a reader is told the choices, in the CLI, over HTTP and in MCP alike.
 */
export const listingChoices = <S extends Schema.Top>(schema: S) => {
  const literals = literalsOf(schema.ast);
  const expected = literals === undefined ? discriminatedBy(schema.ast) : oneOf(literals);
  return schema.annotate(expected === undefined ? {} : { message: `Expected ${expected}` });
};
