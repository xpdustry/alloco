import { Access, Ids, Resources } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

import type { Viewer } from "#access/AccessPolicy.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

const isProject = Schema.is(Ids.ProjectId);
const isUnit = Schema.is(Ids.UnitId);

/** Match getProject, getUnit and getOrganisation, including a guest invited to just one server. */
const visible = Effect.fn("Links.visible")(function* (
  viewer: Viewer,
  id: Resources.LinkTarget["id"],
) {
  if (isProject(id)) return (yield* viewer.reach(Access.projectScope(id))) !== "none";
  const decision = yield* viewer.decide(
    isUnit(id)
      ? { action: "power.read", targets: { unit: id } }
      : { action: "org.read", targets: { org: id } },
  );
  return decision.status === "allow";
});

/** Check uniqueness across the whole node, including retired rows, before checking visibility. */
export const resolveLink = Effect.fn("Links.resolveLink")(function* (
  viewer: Viewer,
  kind: Resources.LinkKind,
  code: string,
) {
  const sql = yield* ReadSql;
  // A long ID's code is its last ten characters, a short one's its whole suffix. Keep `substr`
  // identical to the indexes in migration 0011.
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
  if (target === undefined || other !== undefined || !(yield* visible(viewer, target.id))) {
    return yield* NotFound.make({ resource: code });
  }
  return target;
});
