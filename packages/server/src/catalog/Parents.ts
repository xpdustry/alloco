/**
 * Resolves the parent of an ID whose routes name it too, so a client needs only the ID. The caller
 * must be allowed the parent's listing the ID appears in; otherwise it is as missing as no ID.
 */
import { Access, Ids, type Resources } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient, type Statement } from "effect/sql";

import type { Check, Viewer } from "#access/Policy.ts";
import { NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

interface Child {
  readonly find: (sql: SqlClient.SqlClient, id: string) => Statement.Statement<object>;
  /** What reading the listing under `parent` takes; `undefined` for a parent of the wrong kind. */
  readonly may: (parent: string) => Check | undefined;
}

const isUnitId = Schema.is(Ids.UnitId);
const isOrgId = Schema.is(Ids.OrgId);

const underUnit = (find: Child["find"], may: (unit: Ids.UnitId) => Check): Child => ({
  find,
  may: (parent) => (isUnitId(parent) ? may(parent) : undefined),
});

const underOrg = (find: Child["find"], may: (org: Ids.OrgId) => Check): Child => ({
  find,
  may: (parent) => (isOrgId(parent) ? may(parent) : undefined),
});

const CHILDREN: Readonly<Record<string, Child>> = {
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

const Row = Schema.Struct({ parent: Schema.Union([Ids.UnitId, Ids.OrgId]) });

export const parentOf = Effect.fn("Parents.parentOf")(function* (
  viewer: Viewer,
  id: Resources.ChildId,
) {
  const sql = yield* SqlClient.SqlClient;
  const missing = NotFound.make({ resource: id });
  const child = CHILDREN[id.slice(0, id.indexOf("_"))];
  if (child === undefined) return yield* missing;
  const [found] = yield* child.find(sql, id).pipe(Rows.all(Row));
  const check = found === undefined ? undefined : child.may(found.parent);
  if (found === undefined || check === undefined) return yield* missing;
  const { status } = yield* viewer.decide(check);
  if (status !== "allow") return yield* missing;
  return { id, parentId: found.parent };
});
