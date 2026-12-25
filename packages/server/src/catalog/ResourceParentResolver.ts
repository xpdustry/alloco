import { Access, IdPrefixes, Ids, type Resources } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type Statement } from "effect/sql";

import type { Check, Viewer } from "#access/AccessPolicy.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

type ChildPrefix = {
  readonly [P in Ids.Prefix]: Ids.Id<P> extends Resources.ChildId ? P : never;
}[Ids.Prefix];

interface ChildResolver {
  readonly find: (sql: Query, id: string) => Statement.Statement<object>;
  readonly may: (parent: string) => Check | undefined;
}

const isUnitId = Schema.is(Ids.UnitId);
const isOrgId = Schema.is(Ids.OrgId);

const underUnit = (
  find: ChildResolver["find"],
  may: (unit: Ids.UnitId) => Check,
): ChildResolver => ({
  find,
  may: (parent) => (isUnitId(parent) ? may(parent) : undefined),
});

const underOrg = (find: ChildResolver["find"], may: (org: Ids.OrgId) => Check): ChildResolver => ({
  find,
  may: (parent) => (isOrgId(parent) ? may(parent) : undefined),
});

const PARENT_RESOLVERS: Readonly<Record<ChildPrefix, ChildResolver>> = {
  prt: underUnit(
    (sql, id) => sql`
      SELECT u.id AS parent FROM unit_port p
      JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL WHERE p.id = ${id}`,
    (unit) => ({ action: "network.read", targets: { scope: Access.unitScope(unit) } }),
  ),
  dom: underUnit(
    (sql, id) => sql`
      SELECT u.id AS parent FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
      JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL WHERE d.id = ${id}`,
    (unit) => ({ action: "network.read", targets: { scope: Access.unitScope(unit) } }),
  ),
  mfl: underUnit(
    (sql, id) => sql`
      SELECT u.id AS parent FROM managed_file m
      JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL WHERE m.id = ${id}`,
    (unit) => ({ action: "config.read", targets: { scope: Access.unitScope(unit) } }),
  ),
  run: underUnit(
    (sql, id) => sql`
      SELECT u.id AS parent FROM run r
      JOIN unit u ON u.id = r.unit_id AND u.deleted_at IS NULL WHERE r.id = ${id}`,
    (unit) => ({ action: "power.read", targets: { unit } }),
  ),
  int: underOrg(
    (sql, id) => sql`SELECT organisation_id AS parent FROM integration WHERE id = ${id}`,
    (org) => ({ action: "network.read", targets: { scope: Access.orgScope(org) } }),
  ),
  bpl: underOrg(
    (sql, id) => sql`
      SELECT organisation_id AS parent FROM backup_policy WHERE id = ${id} AND deleted_at IS NULL`,
    (org) => ({ action: "org.read", targets: { org } }),
  ),
  rol: underOrg(
    (sql, id) => sql`
      SELECT organisation_id AS parent FROM role
      WHERE id = ${id} AND organisation_id IS NOT NULL AND deleted_at IS NULL`,
    (org) => ({ action: "role.list", targets: { org } }),
  ),
  rng: underOrg(
    (sql, id) => sql`
      SELECT organisation_id AS parent FROM port_range WHERE id = ${id} AND released_at IS NULL`,
    (org) => ({ action: "org.read", targets: { org } }),
  ),
};

const isChildPrefix = (prefix: string): prefix is ChildPrefix =>
  Object.hasOwn(PARENT_RESOLVERS, prefix);

const Row = Schema.Struct({ parent: Schema.Union([Ids.UnitId, Ids.OrgId]) });

export const parentOf = Effect.fn("Parents.parentOf")(function* (
  viewer: Viewer,
  id: Resources.ChildId,
) {
  const sql = yield* ReadSql;
  const missing = NotFound.make({ resource: id });
  const prefix = IdPrefixes.prefixOf(id);
  if (!isChildPrefix(prefix)) return yield* missing;
  const child = PARENT_RESOLVERS[prefix];
  const [found] = yield* child.find(sql, id).pipe(Rows.all(Row));
  const check = found === undefined ? undefined : child.may(found.parent);
  if (found === undefined || check === undefined) return yield* missing;
  const { status } = yield* viewer.decide(check);
  if (status !== "allow") return yield* missing;
  return { id, parentId: found.parent };
});
