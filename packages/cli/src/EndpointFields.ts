/** An endpoint's path, query and body as flags and arguments of a command, and what they say. */
import { Access, Bytes, Ids, Routes } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as AST from "effect/SchemaAST";
import * as Str from "effect/String";

import { type CliExit, usage } from "./CliErrors.ts";
import * as Durations from "./Durations.ts";
import * as Input from "./FileInput.ts";

/** Fields whose flag is not simply their name without its unit. */
const RENAMED: Readonly<Record<string, string>> = {
  accessKeyId: "access-key-id",
  additionalScopes: "also",
  allocoImage: "image",
  allowedRecipeIds: "allow",
  approvedDomains: "domain",
  backupPolicyId: "policy",
  args: "arg",
  disabled: "disable",
  dockerfileContent: "dockerfile-file",
  dnsIntegrationId: "dns",
  dnsResolvers: "resolver",
  entries: "entry",
  followsOwner: "as-me",
  grants: "grant",
  membershipId: "membership",
  organisationId: "org",
  permissions: "permission",
  pingRoles: "ping-role",
  pingUsers: "ping-user",
  receivingOrgId: "to",
  routes: "route",
  shareGroups: "share-group",
};

const flagOf = (key: string) =>
  RENAMED[key] ??
  key
    .replace(/(?:Id|MiB|Mib|Bytes|Millis|Seconds)$/u, "")
    .replace(/(?<=[a-z0-9])[A-Z]/gu, (letter) => `-${letter}`)
    .toLowerCase();

/** Fields that never go on the command line: they come from a file, a variable or a prompt. */
const SECRET: ReadonlySet<string> = new Set([
  "code",
  "credential",
  "otlpHeaders",
  "password",
  "secretAccessKey",
]);

type Part = "params" | "query" | "payload";

export interface Field {
  readonly part: Part;
  readonly path: ReadonlyArray<string>;
  readonly flag: string;
  readonly ast: AST.AST;
  /** Whether the struct that holds it needs it. */
  readonly needed: boolean;
  /** Whether the request needs the struct that holds it. */
  readonly inNeeded: boolean;
  /** Whether `none` clears the whole struct this is the first field of. */
  readonly clears: boolean;
  /** The kind of a union this field alone says is meant. */
  readonly implies?: string;
}

const nonNull = (ast: AST.AST): ReadonlyArray<AST.AST> =>
  AST.isUnion(ast) ? Arr.filter(ast.types, (type) => !AST.isNull(type)) : [ast];

const isNullable = (ast: AST.AST) => AST.isUnion(ast) && ast.types.some(AST.isNull);

const SCOPES = ["org", "project", "unit", "node"];

export const isRecord = (ast: AST.AST) =>
  nonNull(AST.toEncoded(ast)).some(
    (type) => AST.isObjects(type) && type.indexSignatures.length > 0,
  );

const kindOf = (struct: AST.Objects) => {
  const kind = struct.propertySignatures.find(({ name }) => name === "kind");
  return kind !== undefined && AST.isLiteral(kind.type) ? String(kind.type.literal) : undefined;
};

/** The fields of a union of structs, the discriminator under the name of what holds it. */
const unionFields = (field: Field, structs: ReadonlyArray<AST.Objects>): ReadonlyArray<Field> => {
  const all = Arr.flatMap(structs, (struct) =>
    Arr.map(fieldsOf(field.part, struct, field.path, false), (inner) => ({
      ...inner,
      needed: false,
      implies: kindOf(struct),
    })),
  );
  const kinds = Arr.flatMap(structs, (struct) => {
    const named = kindOf(struct);
    return named === undefined ? [] : [named];
  });
  const kind = { ...field, path: [...field.path, "kind"], ast: Schema.Literals(kinds).ast };
  const others = Arr.filter(all, ({ path }) => path.at(-1) !== "kind");
  return [
    kind,
    ...Arr.map(
      Arr.dedupeWith(others, (one, other) => one.flag === other.flag),
      ({ implies, ...one }) =>
        implies === undefined || others.filter(({ flag }) => flag === one.flag).length > 1
          ? one
          : { ...one, implies },
    ),
  ];
};

/** The fields of a struct, those of the structs inside it among them. */
const fieldsOf = (
  part: Part,
  ast: AST.AST,
  within: ReadonlyArray<string> = [],
  inNeeded = true,
): ReadonlyArray<Field> =>
  Arr.flatMap(AST.isObjects(ast) ? ast.propertySignatures : [], ({ name, type }) => {
    const key = String(name);
    const needed = !AST.isOptional(type);
    const path = [...within, key];
    const field: Field = {
      part,
      path,
      flag: flagOf(key),
      ast: type,
      needed,
      inNeeded,
      clears: false,
    };
    const encoded = AST.toEncoded(type);
    if (key === "scope") return Arr.map(SCOPES, (flag) => ({ ...field, flag }));
    if (key === "args") return [field, { ...field, flag: "secret-arg" }];
    const [struct, ...others] = Arr.filter(nonNull(encoded), AST.isObjects);
    if (struct === undefined || isRecord(type)) return [field];
    if (others.length > 0) return unionFields(field, [struct, ...others]);
    return Arr.map(fieldsOf(part, struct, path, inNeeded && needed), (inner, index) =>
      index === 0 ? { ...inner, clears: isNullable(encoded) } : inner,
    );
  });

/** What a flag's text becomes on the wire; the services are those reading a file needs. */
export type Reader = (text: string) => Effect.Effect<unknown, CliExit, Input.Services>;

const SIZE = /^(?<amount>\d+(?:\.\d+)?)(?<unit>[mgt])(?:i?b)?$/iu;
const UNITS = new Map([
  ["m", Bytes.MiB],
  ["g", Bytes.MiB * 1024],
  ["t", Bytes.MiB * 1024 * 1024],
]);

const bytesIn = (given: string) => {
  const { amount, unit = "" } = SIZE.exec(given)?.groups ?? {};
  return Number(amount) * (UNITS.get(Str.toLowerCase(unit)) ?? Number.NaN);
};

const cpuMillisIn = (given: string) =>
  given.endsWith("m") ? Number(given.slice(0, -1)) : Number(given) * 1000;

export const roleIdOf = (given: string) =>
  Option.match(
    Arr.findFirst(
      Access.BUILT_IN_ROLES,
      (role) => Str.toLowerCase(role.name) === Str.toLowerCase(given),
    ),
    { onNone: () => given, onSome: (role) => role.id },
  );

interface Unit {
  readonly of: RegExp;
  readonly expected: string;
  readonly read: (given: string) => unknown;
}

const UNIT_READERS: ReadonlyArray<Unit> = [
  {
    of: /Mi[Bb]$/u,
    expected: "a size such as 512M or 2G",
    read: (given) => bytesIn(given) / Bytes.MiB,
  },
  { of: /Bytes$/u, expected: "a size such as 512M or 2G", read: bytesIn },
  { of: /[cC]puMillis$/u, expected: "cores (2, 0.5) or millicores (500m)", read: cpuMillisIn },
  { of: /Seconds$/u, expected: Durations.EXAMPLE, read: Durations.secondsIn },
  { of: /^roleId$/u, expected: "a built-in role's name or a role ID (rol_...)", read: roleIdOf },
];

const unitOf = (key: string) => UNIT_READERS.find(({ of }) => of.test(key));

const SAMPLE = "k7m4t9";

/** What an ID looks like, for a schema that takes only one kind of ID. */
const sampleId = (schema: Schema.Codec<unknown>) => {
  const accepts = Schema.is(schema);
  const taken = Arr.filter(Ids.prefixes, (prefix) => accepts(`${prefix}_${SAMPLE}`));
  return taken.length === 1 ? `${taken[0]}_${SAMPLE}` : undefined;
};

const choicesOf = (ast: AST.AST) =>
  Arr.flatMap(nonNull(ast), (type) => (AST.isLiteral(type) ? [String(type.literal)] : []));

const isBoolean = (ast: AST.AST) => {
  const [first, ...others] = nonNull(ast);
  return (
    (first !== undefined && AST.isBoolean(first)) ||
    (others.length === 0 && choicesOf(ast)[0] === "true") ||
    choicesOf(ast).join() === "true,false"
  );
};

const isList = (ast: AST.AST) => nonNull(AST.toEncoded(ast)).some(AST.isArrays);

/** What a list holds, each of which has a flag of its own; anything else as it is. */
const itemOf = (ast: AST.AST) => {
  const list = isList(ast) ? nonNull(ast).find(AST.isArrays) : undefined;
  return list?.rest[0] ?? list?.elements[0] ?? ast;
};

/** One value as the wire takes it, checked by the endpoint's own schema for it. */
const readValue = Effect.fn("Endpoint.readValue")(function* (
  { path, flag, ast, clears }: Field,
  given: string,
) {
  const key = path.at(-1) ?? "";
  const schema = Schema.make<Schema.Codec<unknown>>(itemOf(ast));
  const encoded = AST.toEncoded(schema.ast);
  if ((isNullable(encoded) || clears) && (given === "none" || given === "unlimited")) return null;
  const unit = unitOf(key);
  const isNumber = nonNull(encoded).some(
    (type) => AST.isNumber(type) || (AST.isLiteral(type) && Predicate.isNumber(type.literal)),
  );
  const value = unit?.read(given) ?? (isNumber ? Number(given) : given);
  return yield* Schema.decodeEffect(schema)(value).pipe(
    Effect.as(value),
    Effect.catch((error) => {
      const sample = sampleId(schema);
      const expected =
        unit?.expected ?? (sample === undefined ? undefined : `an ID like ${sample}`);
      return usage(`${flag}: ${expected === undefined ? error.message : `expected ${expected}`}`);
    }),
  );
});

export type Given = Option.Option<string | boolean | ReadonlyArray<string>>;

const describe = ({ path, ast, needed, inNeeded, clears }: Field) => {
  if (path[0] === "revision") return "The revision you read; the current one if left out";
  const encoded = AST.toEncoded(ast);
  const written = AST.resolveDescription(ast);
  return Arr.join(
    [
      ...(written === undefined ? [] : [written]),
      ...(choicesOf(encoded).length > 1 ? [choicesOf(encoded).join("|")] : []),
      ...Option.toArray(
        Option.map(Option.fromUndefinedOr(unitOf(path.at(-1) ?? "")), (u) => u.expected),
      ),
      ...(isNullable(encoded) || clears ? ["`none` clears it"] : []),
      ...(needed && inNeeded ? ["required"] : []),
    ],
    "; ",
  );
};

const flagsFor = (field: Field): Readonly<Record<string, Flag.Flag<Given>>> => {
  const { flag, path, ast } = field;
  const description = describe(field);
  if (SECRET.has(path.at(-1) ?? "")) {
    const { file, env } = Input.secretFlags(flag, `the ${flag}`);
    return { [`${flag}-file`]: file, [`${flag}-env`]: env };
  }
  if (flag === "node" || isBoolean(AST.toEncoded(ast))) {
    return {
      [flag]: Flag.Boolean(flag).pipe(Flag.withDescription(description), Flag.optional),
    };
  }
  const text = Flag.String(flag).pipe(Flag.withMetavar(flag.toUpperCase()));
  if (!isList(ast) && !isRecord(ast)) {
    return { [flag]: text.pipe(Flag.withDescription(description), Flag.optional) };
  }
  const repeated = text.pipe(
    Flag.withDescription(`${description} (repeatable)`),
    Flag.atLeast(0),
    Flag.map((given) => (given.length === 0 ? Option.none() : Option.some(given))),
  );
  return { [flag]: repeated };
};

const nameOf = (arg: string) => arg.replace(/\?|\.\.\./u, "");

/** `arg` as an argument; `?` ends an optional one, and `...` one that takes every word left. */
const argumentFor = (arg: string, field: Field | undefined): Argument.Argument<Given> => {
  const text = Argument.String(nameOf(arg));
  if (field === undefined) {
    return arg.endsWith("?") ? Argument.optional(text) : Argument.map(text, Option.some);
  }
  const described = text.pipe(Argument.withDescription(describe(field)));
  if (arg.endsWith("...")) {
    return described.pipe(
      Argument.atLeast(1),
      Argument.map((words) => Option.some(words.join(" "))),
    );
  }
  if (isList(field.ast)) return described.pipe(Argument.atLeast(1), Argument.map(Option.some));
  return arg.endsWith("?") ? Argument.optional(described) : Argument.map(described, Option.some);
};

/** A flag for each field, but for those `args` takes. `plain` are arguments that are no field. */
export const paramsOf = (
  fields: ReadonlyArray<Field>,
  args: ReadonlyArray<string>,
  plain: ReadonlyArray<string>,
) => {
  const names = Arr.map(args, nameOf);
  const flags = Arr.map(
    Arr.filter(fields, ({ flag }) => !names.includes(flag)),
    flagsFor,
  );
  const positional = Arr.map([...args, ...plain], (arg) => {
    const name = nameOf(arg);
    const field = fields.find(({ flag }) => flag === name);
    if (field === undefined && args.includes(arg)) throw new Error(`no field ${name}`);
    return [name, argumentFor(arg, field)] as const;
  });
  return {
    flags: Object.fromEntries(Arr.flatMap(flags, (named) => Object.entries(named))),
    positional: Object.fromEntries(positional),
  };
};

export const fieldsAt = (key: Routes.Route): ReadonlyArray<Field> => {
  const { params, query, payload } = Routes.endpointOf(key);
  const body = Arr.flatMap([...payload.values()], ({ schemas }) => schemas);
  return [
    ...(params === undefined ? [] : fieldsOf("params", params.ast)),
    ...(query === undefined ? [] : fieldsOf("query", query.ast)),
    ...Arr.flatMap(body, ({ ast }) => fieldsOf("payload", ast)),
  ];
};

/** Fields as a person gives them. */
export const spelled = (fields: ReadonlyArray<Field>) =>
  Arr.join(
    Arr.map(fields, ({ flag, path }) =>
      SECRET.has(path.at(-1) ?? "") ? `--${flag}-file (- for stdin) or --${flag}-env` : `--${flag}`,
    ),
    " or ",
  );

/** What the command line says: the value of a flag or an argument. */
export type Typed = (flag: string) => Given;

export const textOf = (given: Given) => Option.filter(given, Predicate.isString);

export interface Reading {
  /** Flags for values the command line cannot say as the wire does. */
  readonly readers?: Readonly<Record<string, Reader>>;
  /** Asks for a secret at a terminal when no flag says where it is. */
  readonly ask?: Effect.Effect<Redacted.Redacted<string>, CliExit, Input.Services>;
}

/** What the command line says of `field`, as the wire takes it. */
export const valueOf = Effect.fn("Endpoint.valueOf")(function* (
  field: Field,
  typed: Typed,
  { ask, readers }: Reading,
) {
  const { flag, path, ast } = field;
  const given = typed(flag);
  const reader = readers?.[flag] ?? ((text: string) => readValue(field, text));
  const some = (value: unknown) => Option.some(value);
  if (SECRET.has(path.at(-1) ?? "")) {
    const source = { file: textOf(typed(`${flag}-file`)), env: textOf(typed(`${flag}-env`)) };
    const secret = yield* Input.secret(flag, source);
    if (Option.isSome(secret)) return some(Redacted.value(secret.value));
    return ask === undefined
      ? Option.none<unknown>()
      : yield* Effect.map(ask, (asked) => some(Redacted.value(asked)));
  }
  if (Option.isNone(given)) return Option.none<unknown>();
  const { value } = given;
  if (path.at(-1) === "scope") return some(flag === "node" ? flag : `${flag}:${String(value)}`);
  if (Predicate.isBoolean(value)) {
    return some(choicesOf(AST.toEncoded(ast)).length === 2 ? String(value) : value);
  }
  if (Predicate.isString(value)) {
    const read = yield* reader(value);
    return some(read);
  }
  if (value.length === 1 && value[0] === "none") return some([]);
  if (value.length === 1 && value[0] === "all" && isNullable(AST.toEncoded(ast))) return some(null);
  const read = yield* Effect.forEach(value, reader, { concurrency: 1 });
  return some(read);
});
