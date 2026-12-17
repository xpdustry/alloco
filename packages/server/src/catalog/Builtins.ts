/**
 * The `ALLOCO_*` values a server gets without setting them, in its container's environment and in
 * its file templates. Starts, the restart fingerprint and the variable list all take them from here.
 */
import { Catalog, Ids, TemplateSyntax } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import * as Rows from "#store/Rows.ts";

import { recipeAt } from "./RecipeRevisions.ts";

/** A port the server's recipe declares. */
export interface NamedPort {
  readonly name: string;
  readonly containerPort: number;
  readonly protocol: Catalog.Protocol;
  /** `null` while the server keeps it private. */
  readonly hostPort: number | null;
}

export interface Builtins {
  readonly organisation: string;
  readonly project: string;
  readonly server: string;
  /** Primary hostname, or `null` if unclaimed. */
  readonly domain: typeof PrimaryRow.Type | null;
  readonly ports: ReadonlyArray<NamedPort>;
}

export interface Builtin {
  readonly key: string;
  readonly value: string | null;
  /** Why `value` is `null`. */
  readonly unavailable?: string;
}

export const SERVER = "ALLOCO_SERVER";
const NO_DOMAIN = "This server has no domain yet.";

const has = (key: string, value: string): Builtin => ({ key, value });
const lacks = (key: string, unavailable: string): Builtin => ({ key, value: null, unavailable });

const urlOf = ({ hostname: domain, kind }: typeof PrimaryRow.Type) =>
  kind === "direct"
    ? lacks(
        "ALLOCO_URL",
        "The primary domain connects directly to a TCP or UDP port. It has no HTTPS URL.",
      )
    : Str.startsWith("*.")(domain)
      ? lacks("ALLOCO_URL", `The primary domain ${domain} is a wildcard, so it has no single URL.`)
      : has("ALLOCO_URL", `https://${domain}`);

const portOf = ({ name, containerPort, protocol, hostPort }: NamedPort) => {
  const key = TemplateSyntax.portBuiltin(name);
  return hostPort === null
    ? lacks(
        key,
        `The server's port ${name} (${containerPort}/${protocol}) is not published. Publish it.`,
      )
    : has(key, String(hostPort));
};

/** Every built-in by name, those without a value included. */
export const entriesOf = (builtins: Builtins): ReadonlyArray<Builtin> => [
  has("ALLOCO_ORG", builtins.organisation),
  has("ALLOCO_PROJECT", builtins.project),
  has(SERVER, builtins.server),
  ...(builtins.domain === null
    ? [lacks("ALLOCO_DOMAIN", NO_DOMAIN), lacks("ALLOCO_URL", NO_DOMAIN)]
    : [has("ALLOCO_DOMAIN", builtins.domain.hostname), urlOf(builtins.domain)]),
  ...Arr.map(builtins.ports, portOf),
];

/** The built-ins that have a value. */
export const valuesOf = (builtins: Builtins): Readonly<Record<string, string>> =>
  Record.fromEntries(
    Arr.filterMap(entriesOf(builtins), ({ key, value }) =>
      value === null ? Result.failVoid : Result.succeed([key, value] as const),
    ),
  );

const PrimaryRow = Schema.Struct({
  hostname: Schema.String,
  kind: Schema.Literals(["http", "direct"]),
});

/** Preserve the previous implicit HTTP primary when upgrading a server with both kinds. */
export const primaryOrder = (sql: SqlClient.SqlClient) =>
  sql`q.primary_at IS NULL, q.primary_at DESC, q.kind = 'direct', q.created_at, q.id`;

export const primaryClaim = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT q.hostname, q.kind FROM domain_claim q JOIN unit_port p ON p.id = q.port_id
      WHERE p.unit_id = ${unit}
      ORDER BY ${primaryOrder(sql)} LIMIT 1
    `.pipe(Rows.oneOption(PrimaryRow), Effect.map(Option.getOrNull)),
  );

export const primaryDomain = (unit: Ids.UnitId) =>
  Effect.map(primaryClaim(unit), (claim) => claim?.hostname ?? null);

const PortRow = Schema.Struct({
  container_port: Schema.Int,
  protocol: Catalog.Protocol,
  host_port: Schema.NullOr(Schema.Int),
});
export type PortRow = typeof PortRow.Type;

/** The unit's own ports, with the host port each is published on. */
export const unitPorts = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT p.container_port, p.protocol, c.host_port
      FROM unit_port p LEFT JOIN port_claim c ON c.port_id = p.id
      WHERE p.unit_id = ${unit} ORDER BY p.container_port, p.protocol
    `.pipe(Rows.all(PortRow)),
  );

/** Names the unit's ports as its recipe does, including declared ports the unit does not have. */
export const namedPorts = (
  declared: Recipe["ports"],
  ports: ReadonlyArray<PortRow>,
): ReadonlyArray<NamedPort> =>
  Arr.map(declared, ({ name, containerPort, protocol }) => ({
    name,
    containerPort,
    protocol,
    hostPort: Arr.findFirst(
      ports,
      (row) => row.container_port === containerPort && row.protocol === protocol,
    ).pipe(
      Option.map((row) => row.host_port),
      Option.getOrNull,
    ),
  }));

const FactsRow = Schema.Struct({
  organisation: Schema.String,
  project: Schema.String,
  server: Schema.String,
  recipe_revision_id: Schema.NullOr(Ids.RecipeRevisionId),
});

/**
 * The built-ins `unit` gets on its next start, in the caller's SQLite snapshot. `"published"` skips
 * reading the recipe of a unit that publishes nothing, so its private ports may be missing.
 */
export const read = Effect.fn("Builtins.read")(function* (
  unit: Ids.UnitId,
  which: "all" | "published",
) {
  const sql = yield* SqlClient.SqlClient;
  const facts = yield* sql`
    SELECT o.name AS organisation, p.name AS project, u.name AS server, s.recipe_revision_id
    FROM unit u JOIN project p ON p.id = u.project_id
    JOIN organisation o ON o.id = p.organisation_id
    LEFT JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.id = ${unit}
  `.pipe(Rows.oneOption(FactsRow));
  if (Option.isNone(facts)) return Option.none<Builtins>();
  const { recipe_revision_id: revision, ...names } = facts.value;
  const ports = yield* unitPorts(unit);
  const skipped = which === "published" && Arr.every(ports, (port) => port.host_port === null);
  const declared =
    revision === null || skipped
      ? []
      : yield* recipeAt(revision).pipe(
          Effect.map((recipe) => recipe.ports),
          Effect.catchTags({ RecipeInvalid: () => Effect.succeed([]) }),
        );
  const builtins: Builtins = {
    ...names,
    domain: yield* primaryClaim(unit),
    ports: namedPorts(declared, ports),
  };
  return Option.some(builtins);
});
