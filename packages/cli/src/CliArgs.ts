import { Access, Catalog, Console, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, CliError, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Str from "effect/String";

import { usage } from "./CliErrors.ts";

/** Decodes a value given on the command line; `label` names it when refused, as `<port>` or `--cpu`. */
export const parse = <T>(schema: Schema.Codec<T, unknown>, label?: string, refused?: string) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (value: unknown) =>
    Effect.mapError(decode(value), (error) =>
      CliError.ValidationError.make({
        message: refused ?? (label === undefined ? error.message : `${label}: ${error.message}`),
      }),
    );
};

/** An ID's suffix as alloco mints short ones, to show what an ID looks like. */
const SAMPLE_SUFFIX = "k7m4t9";

/** Where a person finds the IDs the commands they type most take. */
const LISTED_BY: Partial<Record<Ids.Prefix, string>> = {
  org: "alloco org list",
  prj: "alloco project list",
  unt: "alloco unit list --project …",
  vol: "alloco volume list --project …",
};

/** What `label` says when refused for an ID: one like it and where to find one, never its pattern. */
const refusal = (label: string, schema: Schema.Codec<unknown, unknown>) => {
  const accepts = Schema.is(schema);
  // An ID takes one prefix: a schema that takes several, such as a variable name, is no ID.
  const [prefix, ...others] = Ids.prefixes.filter((candidate) =>
    accepts(`${candidate}_${SAMPLE_SUFFIX}`),
  );
  if (prefix === undefined || others.length > 0) return undefined;
  const listed = LISTED_BY[prefix];
  return `${label}: expected an ID like ${prefix}_${SAMPLE_SUFFIX}${listed === undefined ? "" : ` (${listed})`}`;
};

export const argument = <T>(name: string, schema: Schema.Codec<T, unknown>, description: string) =>
  Argument.String(name).pipe(
    Argument.withDescription(description),
    Argument.mapEffect(parse(schema, `<${name}>`, refusal(`<${name}>`, schema))),
  );

export const flag = <T>(name: string, schema: Schema.Codec<T, unknown>, description: string) =>
  Flag.String(name).pipe(
    Flag.withMetavar(name.toUpperCase()),
    Flag.withDescription(description),
    Flag.mapEffect(parse(schema, `--${name}`, refusal(`--${name}`, schema))),
  );

export const optFlag = <T>(name: string, schema: Schema.Codec<T, unknown>, description: string) =>
  flag(name, schema, description).pipe(Flag.optional);

export const boolFlag = (name: string, description: string, defaultValue = false) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(defaultValue));

export const intRange = (
  name: string,
  bounds: { readonly minimum: number; readonly maximum: number },
  description: string,
) =>
  Flag.Int(name).pipe(
    Flag.withDescription(description),
    Flag.mapEffect(parse(Schema.Int.check(Schema.isBetween(bounds)), `--${name}`)),
    Flag.optional,
  );

export const timeFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withMetavar("ISO"),
    Flag.withDescription(description),
    Flag.mapEffect(parse(Schema.DateTimeUtcFromString, `--${name}`)),
    Flag.optional,
  );

export const org = argument("org", Ids.OrgId, "Organisation ID (org_...)");
export const project = argument("project", Ids.ProjectId, "Project ID (prj_...)");
export const unit = argument("unit", Ids.UnitId, "Unit ID (unt_...)");
export const volume = argument("volume", Ids.VolumeId, "Volume ID (vol_...)");
export const operation = argument("operation", Ids.OperationId, "Operation ID (op_...)");

export const orgFlag = flag("org", Ids.OrgId, "Organisation ID (org_...)");
export const projectFlag = flag("project", Ids.ProjectId, "Project ID (prj_...)");
export const unitFlag = flag("unit", Ids.UnitId, "Unit ID (unt_...)");

/** A project named by `--project` or, as people keep typing it, as the command's argument. */
export const projectEither = {
  project: projectFlag.pipe(Flag.optional),
  projectArgument: argument("project", Ids.ProjectId, "Project ID (prj_...), or as --project").pipe(
    Argument.optional,
  ),
};

/** The one project {@link projectEither} names, given once either way or the same both ways. */
export const theProject = ({
  project,
  projectArgument,
}: {
  readonly project: Option.Option<Ids.ProjectId>;
  readonly projectArgument: Option.Option<Ids.ProjectId>;
}) => {
  if (Option.isSome(project) && Option.isSome(projectArgument)) {
    return project.value === projectArgument.value
      ? Effect.succeed(project.value)
      : usage("name one project: as an argument or as --project, not two");
  }
  return Option.match(
    Option.orElse(project, () => projectArgument),
    {
      onNone: () => usage("missing <project> (or --project)"),
      onSome: Effect.succeed,
    },
  );
};

interface ScopeGiven {
  readonly org: Option.Option<Ids.OrgId>;
  readonly project: Option.Option<Ids.ProjectId>;
  readonly unit: Option.Option<Ids.UnitId>;
}

/**
 * `--org`, `--project`, `--unit` or `--node`: the place something is listed, made or moved at, the
 * node itself included.
 */
export const placeFlags = {
  org: orgFlag.pipe(Flag.optional),
  project: projectFlag.pipe(Flag.optional),
  unit: unitFlag.pipe(Flag.optional),
  node: Flag.Boolean("node").pipe(
    Flag.withDescription("The node itself, in place of --org, --project or --unit"),
    Flag.withDefault(false),
  ),
};

const scopesGiven = ({ org, project, unit }: ScopeGiven): ReadonlyArray<Access.TenantScope> => [
  ...Option.toArray(Option.map(org, Access.orgScope)),
  ...Option.toArray(Option.map(project, Access.projectScope)),
  ...Option.toArray(Option.map(unit, Access.unitScope)),
];

const atMostOne = <A>(given: ReadonlyArray<A>, flags: string) =>
  given.length > 1 ? usage(`pass only one of ${flags}`) : Effect.succeed(Arr.head(given));

const exactlyOne = <A>(given: Option.Option<A>, flags: string) =>
  Option.match(given, {
    onNone: () => usage(`pass one of ${flags}`),
    onSome: Effect.succeed,
  });

const PLACE_FLAGS = "--org, --project, --unit or --node";

export const maybePlace = (given: ScopeGiven & { readonly node: boolean }) =>
  atMostOne<Access.Scope>(
    [...scopesGiven(given), ...(given.node ? ([Access.NODE_SCOPE] as const) : [])],
    PLACE_FLAGS,
  );

export const placeOf = (given: ScopeGiven & { readonly node: boolean }) =>
  Effect.flatMap(maybePlace(given), (found) => exactlyOne(found, PLACE_FLAGS));

const BUILT_IN = new Map(
  Arr.map(Access.BUILT_IN_ROLES, (role) => [Str.toLowerCase(role.name), role.id] as const),
);

const isRoleId = Schema.is(Ids.RoleId);

/** A role named as the CLI takes it: a built-in role's name in any case, or a role ID. */
export const roleIdOf = (given: string) => {
  const roleId = BUILT_IN.get(Str.toLowerCase(given)) ?? given;
  return isRoleId(roleId) ? Option.some(roleId) : Option.none();
};

const ROLE_NAMES = Arr.join(
  Arr.map(Access.BUILT_IN_ROLES, (role) => Str.toLowerCase(role.name)),
  ", ",
);

const resolveRole = (given: string) =>
  Effect.fromOption(roleIdOf(given)).pipe(
    Effect.mapError(() =>
      CliError.ValidationError.make({
        message: `invalid role "${given}": expected ${ROLE_NAMES}, or a role ID (rol_...)`,
      }),
    ),
  );

const ROLE = `Role: ${ROLE_NAMES}, or a role ID (rol_...)`;

export const role = Argument.String("role").pipe(
  Argument.withDescription(ROLE),
  Argument.mapEffect(resolveRole),
);

export const roleFlag = Flag.String("role").pipe(
  Flag.withMetavar("ROLE"),
  Flag.withDescription(ROLE),
  Flag.mapEffect(resolveRole),
);

export const roleName = (roleId: Ids.RoleId) =>
  Option.match(
    Arr.findFirst(Access.BUILT_IN_ROLES, (builtIn) => builtIn.id === roleId),
    { onNone: () => roleId, onSome: (builtIn) => Str.toLowerCase(builtIn.name) },
  );

/**
 * Repeatable `--name KEY=VALUE` pairs: each value decoded by `value`, then the whole record by
 * `schema`, which refuses keys it does not name.
 */
export const pairs = <A>(
  name: string,
  metavar: string,
  description: string,
  value: Schema.Codec<unknown, string>,
  schema: Schema.Codec<A, unknown>,
) => {
  const decodeValue = Schema.decodeUnknownEffect(value);
  const decodeWhole = Schema.decodeUnknownEffect(schema);
  return Flag.KeyValuePair(name).pipe(
    Flag.withMetavar(metavar),
    Flag.withDescription(`${description} (repeatable)`),
    Flag.mapEffect((given) =>
      Effect.forEach(
        Object.entries(given),
        ([key, raw]) => Effect.map(decodeValue(raw), (decoded) => [key, decoded] as const),
        { concurrency: 1 },
      ).pipe(
        Effect.flatMap((entries) =>
          decodeWhole(Object.fromEntries(entries), { onExcessProperty: "error" }),
        ),
        Effect.mapError((error) =>
          CliError.ValidationError.make({ message: `--${name}: ${error.message}` }),
        ),
      ),
    ),
    Flag.optional,
  );
};

const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** A schema's value, or `null` spelled `none`. */
export const orNone = <T>(schema: Schema.Codec<T, unknown>, label: string) => {
  const decode = parse(schema, label);
  return (given: string) => (given === "none" ? Effect.succeed(null) : decode(given));
};

export const revision = Flag.Int("revision").pipe(
  Flag.withDescription("The revision you read; omit to fetch the current revision"),
  Flag.mapEffect(parse(Positive, "--revision")),
  Flag.optional,
);

export const count = (name: string, description: string) =>
  Flag.Int(name).pipe(
    Flag.withDescription(description),
    Flag.mapEffect(parse(Positive, `--${name}`)),
  );

const UnlimitedOrAmount = Schema.Union([
  Schema.Literal("unlimited").pipe(
    Schema.decodeTo(Schema.Null, {
      decode: SchemaGetter.transform(() => null),
      encode: SchemaGetter.transform(() => "unlimited" as const),
    }),
  ),
  Schema.String.check(Schema.isPattern(/^\d+$/u)).pipe(Schema.decodeTo(Schema.FiniteFromString)),
]);

export const budgetAxisOf = (axis: Schema.Codec<number | null>) =>
  UnlimitedOrAmount.pipe(Schema.decodeTo(axis));

export const budgetAxis = (name: string, axis: Schema.Codec<number | null>, description: string) =>
  flag(name, budgetAxisOf(axis), description);

export const limit = Flag.Int("limit").pipe(
  Flag.withDescription(`Maximum entries to return (up to ${Runtime.MAX_PAGE_LIMIT})`),
  Flag.mapEffect(
    parse(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Runtime.MAX_PAGE_LIMIT })),
      "--limit",
    ),
  ),
  Flag.optional,
);

/** How many console lines to return, up to what one read of the console holds. */
export const outputLimit = (description: string) =>
  Flag.Int("limit").pipe(
    Flag.withDescription(`${description} (up to ${Console.MAX_OUTPUT_LIMIT})`),
    Flag.mapEffect(
      parse(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Console.MAX_OUTPUT_LIMIT })),
        "--limit",
      ),
    ),
    Flag.optional,
  );

const Name = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const name = (description: string) =>
  Flag.String("name").pipe(
    Flag.withDescription(description),
    Flag.mapEffect(parse(Name, "--name")),
  );

export const newName = Argument.String("name").pipe(
  Argument.withDescription("New name"),
  Argument.mapEffect(parse(Name, "<name>")),
);

const quantity = (
  name: string,
  metavar: string,
  description: string,
  read: (given: string) => number,
  schema: Schema.Codec<number, number>,
) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return Flag.String(name).pipe(
    Flag.withMetavar(metavar),
    Flag.withDescription(description),
    Flag.mapEffect((given) =>
      Effect.mapError(decode(read(given)), () =>
        CliError.ValidationError.make({
          message: `invalid --${name} "${given}": expected ${description}`,
        }),
      ),
    ),
  );
};

const CPU = /^(?:(?<millis>\d+)m|(?<cores>\d+(?:\.\d+)?))$/u;

const cpuMillisOf = (given: string) => {
  const { millis, cores } = CPU.exec(given)?.groups ?? {};
  return millis === undefined ? Number(cores) * 1000 : Number(millis);
};

export const cpu = quantity(
  "cpu",
  "CPU",
  "CPU as cores (2, 0.5) or millicores (500m)",
  cpuMillisOf,
  Catalog.UnitLimits.fields.cpuMillis,
);

const SIZE = /^(?<amount>\d+(?:\.\d+)?)(?<unit>[mgt])(?:i?b)?$/iu;
const MIB_PER = new Map([
  ["m", 1],
  ["g", 1024],
  ["t", 1024 * 1024],
]);

const mibOf = (given: string) => {
  const { amount, unit: letter = "" } = SIZE.exec(given)?.groups ?? {};
  return Number(amount) * (MIB_PER.get(Str.toLowerCase(letter)) ?? Number.NaN);
};

export const memory = quantity(
  "memory",
  "SIZE",
  "a size with its unit, such as 512M, 2GiB or 1.5G (powers of 1024)",
  mibOf,
  Catalog.UnitLimits.fields.memoryMiB,
);

export const some = <const K extends string, A>(key: K, value: Option.Option<A>) =>
  Option.match(value, {
    onNone: () => ({}),
    onSome: (given) => Record.singleton(key, given),
  });

/** Builds a partial object containing only the keys whose `Option` values are `Some`. */
export const pickSome = <const T extends Readonly<Record<string, Option.Option<unknown>>>>(
  fields: T,
): { [K in keyof T]?: T[K] extends Option.Option<infer A> ? A : never } => {
  const out: { [K in keyof T]?: T[K] extends Option.Option<infer A> ? A : never } = {};
  for (const [key, value] of Object.entries(fields)) {
    if (Option.isSome(value)) Reflect.set(out, key, value.value);
  }
  return out;
};
