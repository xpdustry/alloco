/**
 * Visibility checks for auxiliary IDs referenced in request fields or routes (builds, volumes,
 * integrations, policies, ports). Unreachable IDs fail identically to nonexistent IDs.
 */
import { Access, type Errors, Ids } from "@alloco/contract";
import { IdPrefixes } from "@alloco/contract/pure";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient, type Statement } from "effect/sql";

import { Invalid, NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import type * as Policy from "./Policy.ts";

type Prefix = "org" | "unt" | "bld" | "vol" | "int" | "bpl" | "prt";

export type Referenced = Ids.Id<Prefix>;

export const isReferenced: (value: unknown) => value is Referenced = Schema.is(
  Schema.Union([
    Ids.OrgId,
    Ids.UnitId,
    Ids.BuildId,
    Ids.VolumeId,
    Ids.IntegrationId,
    Ids.BackupPolicyId,
    Ids.PortId,
  ]),
);

/** Referenced ID with an optional validation error code; omitting `code` fails with `NotFound`. */
export interface Reference {
  readonly id: Referenced;
  readonly code?: Errors.ValidationCode;
}

type Place = (sql: SqlClient.SqlClient, id: string) => Statement.Statement<unknown>;

/** Extra read check required beyond scope reachability (builds require `build.list`). */
const READS: { readonly [P in Prefix]?: (scope: Access.Scope) => Policy.Check | undefined } = {
  bld: (scope) => {
    const place = Access.parseScope(scope);
    return place.kind === "project"
      ? { action: "build.list", targets: { project: place.id } }
      : undefined;
  },
};

const PLACES: { readonly [P in Prefix]: Place } = {
  org: (sql, id) => sql`
    SELECT 'org:' || id AS scope FROM organisation WHERE id = ${id} AND deleted_at IS NULL`,
  unt: (sql, id) => sql`
    SELECT 'unit:' || id AS scope FROM unit WHERE id = ${id} AND deleted_at IS NULL`,
  bld: (sql, id) => sql`SELECT 'project:' || project_id AS scope FROM build WHERE id = ${id}`,
  vol: (sql, id) => sql`
    SELECT 'project:' || project_id AS scope FROM volume WHERE id = ${id} AND deleted_at IS NULL`,
  int: (sql, id) => sql`
    SELECT 'org:' || organisation_id AS scope FROM integration WHERE id = ${id}`,
  bpl: (sql, id) => sql`
    SELECT 'org:' || organisation_id AS scope FROM backup_policy
    WHERE id = ${id} AND deleted_at IS NULL`,
  prt: (sql, id) => sql`SELECT 'unit:' || unit_id AS scope FROM unit_port WHERE id = ${id}`,
};

const isPrefix = (prefix: string): prefix is Prefix => Object.hasOwn(PLACES, prefix);

const ScopeRow = Schema.Struct({ scope: Access.Scope });

const allowed = (viewer: Policy.Viewer, check: Policy.Check | undefined) =>
  check === undefined
    ? Effect.succeed(false)
    : Effect.map(viewer.decide(check), (decision) => decision.status === "allow");

export const seen = Effect.fn("References.seen")(function* (
  viewer: Policy.Viewer,
  { id, code }: Reference,
) {
  const sql = yield* SqlClient.SqlClient;
  const prefix = IdPrefixes.prefixOf(id);
  const found = isPrefix(prefix)
    ? yield* PLACES[prefix](sql, id).pipe(Rows.oneOption(ScopeRow))
    : Option.none();
  const read = isPrefix(prefix) ? READS[prefix] : undefined;
  const readable =
    Option.isSome(found) &&
    (yield* viewer.reach(found.value.scope)) !== "none" &&
    (read === undefined || (yield* allowed(viewer, read(found.value.scope))));
  if (!readable) {
    return yield* code === undefined
      ? NotFound.make({ resource: id })
      : Invalid.make({ code, detail: `${id} was not found.` });
  }
});
