/** Files what happened in History, in the commit that did it. */
import { Access, type Events, type HistoryVerbs, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { WriteSql } from "#store/WriteSql.ts";

import { placeOf } from "./ScopedPages.ts";

const Detail = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
);
export type Detail = typeof Detail.Type;
const encodeDetail = Schema.encodeEffect(Schema.fromJsonString(Detail));

interface Entry {
  readonly scope: Events.EventScope;
  /** `PrincipalLoader.actorKey` of who did it, or `system`. */
  readonly actor: string;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Detail;
  readonly at: number;
  readonly operationId?: Ids.OperationId | null | undefined;
}

export const fileHistory = Effect.fn("HistoryEntries.fileHistory")(function* (entry: Entry) {
  const sql = yield* WriteSql;
  const { scope, actor, verb, at, operationId = null } = entry;
  const id = yield* Ids.make("aud");
  const detail = yield* Effect.orDie(encodeDetail(entry.detail));
  const place = yield* placeOf(scope);
  yield* sql`
    INSERT INTO history_entry
      (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json, operation_id)
    VALUES (${id}, ${at}, ${place?.org ?? null}, ${place?.project ?? null},
      ${place?.unit ?? null}, ${actor}, ${verb}, ${detail}, ${operationId})
  `;
  return {
    type: "history.appended",
    at: DateTime.makeUnsafe(at),
    scope,
    resourceId: id,
    revision: null,
    data: { entryId: id },
  } satisfies Events.EventDraft;
});

/** Files what happened to a server. */
export const appendHistory = ({
  unitId,
  ...entry
}: Omit<Entry, "scope"> & { readonly unitId: Ids.UnitId }) =>
  fileHistory({ ...entry, scope: Access.unitScope(unitId) });
