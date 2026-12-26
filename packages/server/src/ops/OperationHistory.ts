import { Access, type Events, type HistoryVerbs, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

const isAccessScope = Schema.is(Access.Scope);

interface Ancestry {
  readonly org: Ids.OrgId | null;
  readonly project: Ids.ProjectId | null;
  readonly unit: Ids.UnitId | null;
}

const NO_PLACE: Ancestry = { org: null, project: null, unit: null };

const AncestryRow = Schema.Struct({
  organisation_id: Ids.OrgId,
  project_id: Schema.NullOr(Ids.ProjectId),
});

const ancestryOf = Effect.fn("OperationRunner.ancestryOf")(function* (scope: Events.EventScope) {
  if (!isAccessScope(scope)) return NO_PLACE;
  const place = Access.parseScope(scope);
  if (place.kind === "node") return NO_PLACE;
  if (place.kind === "org") return { ...NO_PLACE, org: place.id };
  const sql = yield* ReadSql;
  const [row] = yield* (
    place.kind === "project"
      ? sql`SELECT organisation_id, id AS project_id FROM project WHERE id = ${place.id}`
      : sql`
          SELECT p.organisation_id, p.id AS project_id
          FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${place.id}
        `
  ).pipe(Rows.all(AncestryRow));
  const ancestry: Ancestry = {
    org: row?.organisation_id ?? null,
    project: row?.project_id ?? null,
    unit: place.kind === "unit" ? place.id : null,
  };
  return ancestry;
});

export const fileHistory = Effect.fn("OperationRunner.fileHistory")(function* (
  actor: PrincipalLoader.Actor,
  operation: { readonly id: Ids.OperationId | null; readonly scope: Events.EventScope },
  verb: HistoryVerbs.Verb,
  detailJson: string,
  now: number,
) {
  const sql = yield* WriteSql;
  const entryId = yield* Ids.make("aud");
  const place = yield* ancestryOf(operation.scope);
  yield* sql`
    INSERT INTO history_entry
      (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json, operation_id)
    VALUES (${entryId}, ${now}, ${place.org}, ${place.project}, ${place.unit},
      ${PrincipalLoader.actorKey(actor)}, ${verb}, ${detailJson}, ${operation.id})
  `;
  const appended: Events.EventDraft = {
    type: "history.appended",
    at: DateTime.makeUnsafe(now),
    scope: operation.scope,
    resourceId: entryId,
    revision: null,
    data: { entryId },
  };
  return appended;
});
