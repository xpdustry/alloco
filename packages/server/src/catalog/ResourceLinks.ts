/** Where an ID leads: what holds a row that has no page of its own, and what a short link names. */
import { Access, Resources } from "@alloco/contract";
import * as Effect from "effect/Effect";
import type { Statement } from "effect/sql";

import type { Viewer } from "#access/Authorizer.ts";
import { seenBy } from "#access/ResourceReads.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

export const parentOf = Effect.fn("Links.parentOf")(function* (
  viewer: Viewer,
  id: Resources.ChildId,
) {
  const scope = yield* seenBy(viewer, id);
  const parent = scope === undefined ? undefined : Access.parseScope(scope);
  return parent?.kind === "unit" || parent?.kind === "org"
    ? { id, parentId: parent.id }
    : yield* NotFound.make({ resource: id });
});

/** The one target on the node, deleted ones included, whose ID `code` shortens. */
export const resolveLink = Effect.fn("Links.resolveLink")(function* (
  viewer: Viewer,
  kind: Resources.LinkKind,
  code: string,
) {
  const sql = yield* ReadSql;
  // A long ID's code is its last ten characters, a short one's its whole suffix. The indexes of
  // migration 0011 are on this exact `substr`.
  const coded = (column: string, prefix: string) =>
    sql`(${sql.literal(column)} = ${`${prefix}_${code}`} OR (substr(${sql.literal(column)}, -10) = ${code}
      AND length(${sql.literal(column)}) = ${prefix.length + 27}))`;
  const lookups = {
    org: sql`
      SELECT id, id AS organisationId FROM organisation WHERE ${coded("id", "org")} LIMIT 2`,
    project: sql`
      SELECT id, organisation_id AS organisationId FROM project
      WHERE ${coded("id", "prj")} LIMIT 2`,
    unit: sql`
      SELECT u.id, p.organisation_id AS organisationId FROM unit u
      JOIN project p ON p.id = u.project_id WHERE ${coded("u.id", "unt")} LIMIT 2`,
  } satisfies Readonly<Record<Resources.LinkKind, Statement.Statement<unknown>>>;
  const [target, other] = yield* lookups[kind].pipe(Rows.all(Resources.LinkTarget));
  if (
    target === undefined ||
    other !== undefined ||
    (yield* seenBy(viewer, target.id)) === undefined
  ) {
    return yield* NotFound.make({ resource: code });
  }
  return target;
});
