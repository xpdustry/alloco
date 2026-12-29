/**
 * Where each kind of row lies and which action reads it. Whoever may not read a row is told that it
 * does not exist: when a request names it, when a link leads to it, and by the event stream.
 */
import { Access, Actions, IdPrefixes, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import type { Viewer } from "./Authorizer.ts";

interface Read {
  readonly action: Access.Action;
  /** The scope the row lies in, while it is not deleted. */
  readonly find: (sql: Query, id: string) => Statement.Statement<object>;
}

const READS = {
  org: {
    action: "org.read",
    find: (sql, id) =>
      sql`SELECT 'org:' || id AS scope FROM organisation WHERE id = ${id} AND deleted_at IS NULL`,
  },
  prj: {
    // Whoever holds something inside a project sees it, and not all of its settings.
    action: "network.read",
    find: (sql, id) =>
      sql`SELECT 'project:' || id AS scope FROM project WHERE id = ${id} AND deleted_at IS NULL`,
  },
  unt: {
    action: "power.read",
    find: (sql, id) =>
      sql`SELECT 'unit:' || id AS scope FROM unit WHERE id = ${id} AND deleted_at IS NULL`,
  },
  prt: {
    action: "network.read",
    find: (sql, id) => sql`SELECT 'unit:' || unit_id AS scope FROM unit_port WHERE id = ${id}`,
  },
  dom: {
    action: "network.read",
    find: (sql, id) => sql`
      SELECT 'unit:' || p.unit_id AS scope FROM domain_claim d
      JOIN unit_port p ON p.id = d.port_id WHERE d.id = ${id}`,
  },
  mfl: {
    action: "config.read",
    find: (sql, id) => sql`SELECT 'unit:' || unit_id AS scope FROM managed_file WHERE id = ${id}`,
  },
  run: {
    action: "power.read",
    find: (sql, id) => sql`SELECT 'unit:' || unit_id AS scope FROM run WHERE id = ${id}`,
  },
  bld: {
    action: "build.list",
    find: (sql, id) => sql`SELECT 'project:' || project_id AS scope FROM build WHERE id = ${id}`,
  },
  vol: {
    action: "volume.read",
    find: (sql, id) => sql`
      SELECT 'project:' || project_id AS scope FROM volume WHERE id = ${id} AND deleted_at IS NULL`,
  },
  bak: {
    action: "backup.list",
    find: (sql, id) => sql`SELECT 'project:' || project_id AS scope FROM backup WHERE id = ${id}`,
  },
  int: {
    action: "network.read",
    find: (sql, id) =>
      sql`SELECT 'org:' || organisation_id AS scope FROM integration WHERE id = ${id}`,
  },
  bpl: {
    action: "org.read",
    find: (sql, id) => sql`
      SELECT 'org:' || organisation_id AS scope FROM backup_policy
      WHERE id = ${id} AND deleted_at IS NULL`,
  },
  rol: {
    action: "role.list",
    find: (sql, id) => sql`
      SELECT 'org:' || organisation_id AS scope FROM role
      WHERE id = ${id} AND organisation_id IS NOT NULL AND deleted_at IS NULL`,
  },
  rng: {
    action: "org.read",
    find: (sql, id) => sql`
      SELECT 'org:' || organisation_id AS scope FROM port_range
      WHERE id = ${id} AND released_at IS NULL`,
  },
} as const satisfies Partial<Record<Ids.Prefix, Read>>;

type Kind = keyof typeof READS;

const isKind = (prefix: string): prefix is Kind => Object.hasOwn(READS, prefix);

const isVolumeId = Schema.is(Ids.VolumeId);

/** The check that reading the row `id` in `scope` takes; none for a kind not listed here. */
export const readOf = (id: Ids.AnyId, scope: Access.Scope): Access.Check | undefined => {
  const kind = IdPrefixes.prefixOf(id);
  if (!isKind(kind)) return undefined;
  if (isVolumeId(id)) return { action: "volume.read", targets: { volume: id } };
  const { action } = READS[kind];
  if (kind === "bak") return { action, targets: { resource: id } };
  const { at } = Actions.ruleOf(action);
  const place = Access.parseScope(scope);
  if (place.kind === "unit" && at === "unit") return { action, targets: { unit: place.id } };
  if (place.kind === "project" && at === "project")
    return { action, targets: { project: place.id } };
  return place.kind === "org" && (at === "org" || at === "home")
    ? { action, targets: { org: place.id } }
    : { action, targets: { scope } };
};

const ScopeRow = Schema.Struct({ scope: Access.Scope });

/** The scope that holds the row `id`, if `viewer` sees it. */
export const seenBy = Effect.fn("ResourceReads.seenBy")(function* (viewer: Viewer, id: Ids.AnyId) {
  const sql = yield* ReadSql;
  const kind = IdPrefixes.prefixOf(id);
  const [row] = isKind(kind) ? yield* READS[kind].find(sql, id).pipe(Rows.all(ScopeRow)) : [];
  const read = row && readOf(id, row.scope);
  if (row === undefined || read === undefined) return undefined;
  const { status } = yield* viewer.decide(read);
  if (status === "allow") return row.scope;
  // A shared volume shows from every server that mounts it, though not all may change it.
  const mounters = yield* sql`
    SELECT 'unit:' || unit_id AS scope FROM mount WHERE volume_id = ${id}
  `.pipe(Rows.all(ScopeRow));
  for (const { scope } of mounters) if ((yield* viewer.reach(scope)) !== "none") return row.scope;
  return undefined;
});
