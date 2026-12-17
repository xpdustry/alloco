import { Access, type Events, type History, Ids } from "@alloco/contract";
import type { HistoryVerbs } from "@alloco/contract/pure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import type { Home } from "./Roles.ts";

const encodeDetail = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
  ),
);

/** Persist in the mutation's transaction. Only the entry ID goes on the live stream. */
export const append = Effect.fn("AccessHistory.append")(function* (entry: {
  readonly actor: History.HistoryActor;
  readonly home: Home;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Readonly<Record<string, string | boolean>>;
  readonly at: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const id = yield* Ids.make("aud");
  const detail = yield* Effect.orDie(encodeDetail(entry.detail));
  const org = entry.home === Access.NODE_SCOPE ? null : entry.home;
  yield* sql`
    INSERT INTO history_entry (id, at, organisation_id, actor, verb, detail_json)
    VALUES (${id}, ${entry.at}, ${org}, ${entry.actor}, ${entry.verb}, ${detail})
  `;
  const appended: Events.EventDraft = {
    type: "history.appended",
    at: DateTime.makeUnsafe(entry.at),
    scope: org === null ? Access.NODE_SCOPE : Access.orgScope(org),
    resourceId: id,
    revision: null,
    data: { entryId: id },
  };
  return appended;
});
