import { Access, Ids, Resources } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import type { Viewer } from "#access/Policy.ts";
import { NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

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
  const sql = yield* SqlClient.SqlClient;
  // Keep the expressions identical to the indexes in migration 0011.
  const lookups = {
    org: sql`SELECT id, id AS organisationId FROM organisation WHERE substr(id, -10) = ${code} LIMIT 2`,
    project: sql`
      SELECT id, organisation_id AS organisationId FROM project
      WHERE substr(id, -10) = ${code} LIMIT 2`,
    unit: sql`
      SELECT u.id, p.organisation_id AS organisationId FROM unit u
      JOIN project p ON p.id = u.project_id WHERE substr(u.id, -10) = ${code} LIMIT 2`,
  };
  const [target, other] = yield* lookups[kind].pipe(Rows.all(Resources.LinkTarget));
  if (target === undefined || other !== undefined || !(yield* visible(viewer, target.id))) {
    return yield* NotFound.make({ resource: code });
  }
  return target;
});
