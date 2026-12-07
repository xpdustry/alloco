import { Access, History, Ids, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { Authorizer, type ReadFailure, type Seen } from "#access/Authorizer.ts";
import type * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as Rows from "#store/Rows.ts";

import { type Filed, newestPerScope, type Page, scopedPage } from "./OperationQueries.ts";

interface HistoryFilter {
  readonly scope: Runtime.Place;
  readonly before?: Ids.HistoryEntryId | undefined;
  readonly limit: number;
}

interface Shape {
  readonly list: (
    principal: PrincipalLoader.Principal,
    filter: HistoryFilter,
  ) => Effect.Effect<Seen<Page<History.HistoryEntry, Ids.HistoryEntryId>>, ReadFailure>;
}

export class HistoryQueries extends Context.Service<HistoryQueries, Shape>()(
  "alloco/ops/HistoryQueries",
) {}

const EntryRow = Schema.Struct({
  id: Ids.HistoryEntryId,
  at: Schema.Int,
  organisation_id: Schema.NullOr(Ids.OrgId),
  project_id: Schema.NullOr(Ids.ProjectId),
  unit_id: Schema.NullOr(Ids.UnitId),
  actor: Access.Actor,
  actor_name: Schema.NullOr(Schema.String),
  actor_owner_name: Schema.NullOr(Schema.String),
  verb: Schema.String,
  detail_json: Schema.fromJsonString(History.HistoryEntry.fields.detail),
  operation_id: Schema.NullOr(Ids.OperationId),
  request_id: Schema.NullOr(Ids.RequestId),
});
type EntryRow = typeof EntryRow.Type;

const HISTORY: Filed = { table: "history_entries", scope: "place", at: "at" };

const entryOf = (row: EntryRow): History.HistoryEntry => ({
  id: row.id,
  at: DateTime.makeUnsafe(row.at),
  organisationId: row.organisation_id,
  projectId: row.project_id,
  unitId: row.unit_id,
  actor: row.actor,
  actorName:
    row.actor_name === null ? null : { name: row.actor_name, ownerName: row.actor_owner_name },
  verb: row.verb,
  detail: row.detail_json,
  operationId: row.operation_id,
  requestId: row.request_id,
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const load = (filter: HistoryFilter) => (allowedJson: string, limit: number) =>
    SqlClient.SqlClient.use((sql) =>
      Effect.gen(function* () {
        const ids = yield* newestPerScope(HISTORY, allowedJson, filter.before, sql`1 = 1`, limit);
        if (Option.isNone(ids)) return [];
        return yield* sql`
          SELECT h.id, h.at, h.organisation_id, h.project_id, h.unit_id, h.actor,
            coalesce(p.username, CASE WHEN o.id IS NOT NULL THEN t.name END) AS actor_name,
            o.username AS actor_owner_name,
            h.verb, h.detail_json, h.operation_id, h.request_id
          FROM json_each(${allowedJson}) AS s
          JOIN history_entries h ON h.id IN (${ids.value})
          LEFT JOIN persons p ON h.actor GLOB 'person:*' AND p.id = substr(h.actor, 8)
            AND p.deactivated_at IS NULL
          LEFT JOIN tokens t ON h.actor GLOB 'token:*' AND t.id = substr(h.actor, 7)
          LEFT JOIN persons o ON o.id = t.person_id AND o.deactivated_at IS NULL
          ORDER BY h.at DESC, h.id DESC LIMIT ${limit}
        `.pipe(Rows.all(EntryRow));
      }),
    );

  const list: Shape["list"] = (principal, filter) =>
    authorizer.read(principal, (viewer) =>
      scopedPage(viewer, filter.scope, load(filter), filter.limit).pipe(
        Effect.map((page) => ({
          items: Arr.map(page.items, entryOf),
          nextBefore: page.nextBefore,
        })),
      ),
    );

  return HistoryQueries.of({ list });
});

export const layer = Layer.effect(HistoryQueries, make);
