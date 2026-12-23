/**
 * Stamps each committed event with where its scope sits: its organisation, project and unit. A
 * unit never changes project, nor a project its organisation, and deleting one only marks its row,
 * so the path read in the commit that made the change holds for good, even once the resource is gone.
 */
import { type Events, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "./Rows.ts";

const PathRow = Schema.Struct({
  org_id: Ids.OrgId,
  project_id: Schema.NullOr(Ids.ProjectId),
  unit_id: Schema.NullOr(Ids.UnitId),
});

const pathOf = (scope: Events.EventScope) =>
  SqlClient.SqlClient.use((sql) => {
    const split = scope.indexOf(":");
    const id = scope.slice(split + 1);
    switch (scope.slice(0, split)) {
      case "org":
        return sql`SELECT id AS org_id, NULL AS project_id, NULL AS unit_id FROM organisation WHERE id = ${id}`;
      case "project":
        return sql`SELECT organisation_id AS org_id, id AS project_id, NULL AS unit_id FROM project WHERE id = ${id}`;
      case "unit":
        return sql`
          SELECT p.organisation_id AS org_id, u.project_id, u.id AS unit_id
          FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${id}
        `;
      default:
        // The node and a person sit in no organisation.
        return Effect.succeed([]);
    }
  }).pipe(
    Rows.oneOption(PathRow),
    Effect.map(
      Option.map((row): Events.EventPath => ({
        orgId: row.org_id,
        projectId: row.project_id,
        unitId: row.unit_id,
      })),
    ),
  );

/** Adds `path` to each draft under an organisation, reading each scope once per commit. */
export const stamp = Effect.fn("EventPaths.stamp")(function* (
  drafts: ReadonlyArray<Events.EventDraft>,
) {
  const paths = new Map<string, Option.Option<Events.EventPath>>();
  const stamped: Array<Events.EventDraft> = [];
  for (const draft of drafts) {
    const path = paths.get(draft.scope) ?? (yield* pathOf(draft.scope));
    paths.set(draft.scope, path);
    stamped.push(
      Option.match(path, { onNone: () => draft, onSome: (found) => ({ ...draft, path: found }) }),
    );
  }
  return stamped;
});
