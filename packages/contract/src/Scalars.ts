import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";

export const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
  identifier: "Revision",
  description:
    "Monotonic version number incremented on every update. Send the last read value back to prevent overwriting concurrent changes.",
});

export const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })).annotate({
  identifier: "Port",
});

export const Name = Schema.Trimmed.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u, {
    message: "Use a name on one line, without control characters.",
  }),
).annotate({
  identifier: "Name",
});

export const FilePath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
).annotate({
  identifier: "FilePath",
  description: "Absolute, normalized container path inside one of the unit's mounted volumes.",
});

export const OctalFileMode = Schema.String.check(Schema.isPattern(/^0[0-7]{3}$/u)).annotate({
  identifier: "OctalFileMode",
  description: 'Permission bits as a quoted four-digit octal string, such as `"0644"`.',
});

const oneOf = (choices: ReadonlyArray<string>) =>
  choices.length <= 1
    ? (choices[0] ?? "")
    : `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}`;

const literalsOf = (ast: SchemaAST.AST): ReadonlyArray<string> | undefined => {
  if (ast._tag === "Literal") {
    return [typeof ast.literal === "string" ? `"${ast.literal}"` : String(ast.literal)];
  }
  if (ast._tag !== "Union") return undefined;
  const members = ast.types.map(literalsOf);
  return members.every((member) => member !== undefined) ? [...new Set(members.flat())] : undefined;
};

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
 * Adds an explicit `Expected ...` error message listing allowed literal values so callers see
 * valid options instead of only the OpenAPI schema identifier.
 */
export const listingChoices = <S extends Schema.Top>(schema: S) => {
  const literals = literalsOf(schema.ast);
  const expected = literals === undefined ? discriminatedBy(schema.ast) : oneOf(literals);
  return schema.annotate(expected === undefined ? {} : { message: `Expected ${expected}` });
};
