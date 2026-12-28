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

/** Binary byte-size constants and formatting (powers of 1024: KiB, MiB, GiB, TiB). */
const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;
const TiB = 1024 * GiB;
const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

export const Bytes = {
  KiB,
  MiB,
  GiB,
  TiB,
  WHOLE_FILE_MAX: 8 * MiB,
  inodeCapOf: (capBytes: number) => Math.max(1024, Math.floor(capBytes / (16 * KiB))),
  MAX_MIB: Math.floor(Number.MAX_SAFE_INTEGER / MiB),
  format: (bytes: number, digits = 1): string => {
    if (!Number.isFinite(bytes)) return "–";
    const sign = bytes < 0 ? "-" : "";
    let value = Math.abs(bytes);
    let unit = 0;
    while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
      value /= 1024;
      unit += 1;
    }
    const shown = unit === 0 ? String(Math.round(value)) : String(Number(value.toFixed(digits)));
    return `${sign}${shown} ${BYTE_UNITS[unit] ?? "B"}`;
  },
};

const STEERING = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;
const escapePrintable = (text: string): string =>
  text.replace(STEERING, (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`);

/**
 * Text from outside alloco (a DNS record, a provider's error), as a terminal can show it without
 * obeying it.
 */
export const Printable = {
  escape: escapePrintable,
  line: (text: string): string => escapePrintable(text.trim().replace(/\s*[\n\r]\s*/gu, " ")),
  quoted: (output: string): ReadonlyArray<string> =>
    output
      .split("\n")
      .filter((each) => each.trim() !== "")
      .map((each) => `> ${escapePrintable(each.trim())}`),
};

const BEFORE_BRACES = /\$+(?=\{\{)/gu;
const OPENER = /(?<!\$)\$\{\{/u;
const isReservedValue = (written: string): boolean => OPENER.test(written);

/** Variable value escaping between wire and storage. */
export const VariableValues = {
  RESERVED_REFUSAL: "${{ is reserved. Use $${{ to enter it as text.",
  isReserved: isReservedValue,
  escape: (stored: string): string => stored.replace(BEFORE_BRACES, (run) => `$${run}`),
  unescape: (written: string): string | undefined =>
    isReservedValue(written) ? undefined : written.replace(BEFORE_BRACES, (run) => run.slice(1)),
};

declare const HostUidBrand: unique symbol;
declare const HostGidBrand: unique symbol;
declare const ContainerUidBrand: unique symbol;
declare const ContainerGidBrand: unique symbol;

export namespace Ownership {
  export type HostUid = number & { readonly [HostUidBrand]: "HostUid" };
  export type HostGid = number & { readonly [HostGidBrand]: "HostGid" };
  export type ContainerUid = number & { readonly [ContainerUidBrand]: "ContainerUid" };
  export type ContainerGid = number & { readonly [ContainerGidBrand]: "ContainerGid" };
}

/** `uid_t` is unsigned 32-bit, and `(uid_t)-1` (`0xffff_ffff`) tells `chown` to leave the owner unchanged. */
const MAX_UID_GID = 0xffff_fffe;
const isUidGid = (value: number): boolean =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_UID_GID;

const isContainerUid = (value: number): value is Ownership.ContainerUid => isUidGid(value);
const isContainerGid = (value: number): value is Ownership.ContainerGid => isUidGid(value);
const isHostUid = (value: number): value is Ownership.HostUid => isUidGid(value);
const isHostGid = (value: number): value is Ownership.HostGid => isUidGid(value);

const checkedId =
  <T extends number>(is: (value: number) => value is T, kind: string) =>
  (value: number): T => {
    if (is(value)) return value;
    throw new RangeError(`${value} is not a ${kind}`);
  };

const hostUid = checkedId(isHostUid, "host uid");
const hostGid = checkedId(isHostGid, "host gid");
const containerUid = checkedId(isContainerUid, "container uid");
const containerGid = checkedId(isContainerGid, "container gid");

/** Branded UID/GID helpers for host and container namespaces. */
export const Ownership = {
  isContainerUid,
  isContainerGid,
  hostUid,
  hostGid,
  containerUid,
  containerGid,
  DEFAULT_APP_USER: { uid: containerUid(10_000), gid: containerGid(10_000) } as const,
  diskUid: (uid: Ownership.ContainerUid): Ownership.HostUid => hostUid(uid),
  diskGid: (gid: Ownership.ContainerGid): Ownership.HostGid => hostGid(gid),
};
