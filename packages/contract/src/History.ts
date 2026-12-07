/** Wire schemas for the audit history log, paginated newest first. */
import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";

const Detail = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
);

export const ActorName = Schema.Struct({
  name: Schema.String,
  ownerName: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "ActorName",
  description:
    "Who `actor` names, as people read it: a person's username, or a token's name with its owner's username in `ownerName`.",
});
export type ActorName = typeof ActorName.Type;

export const HistoryEntry = Schema.Struct({
  id: Ids.HistoryEntryId,
  at: Schema.DateTimeUtcFromString,
  organisationId: Schema.NullOr(Ids.OrgId),
  projectId: Schema.NullOr(Ids.ProjectId),
  unitId: Schema.NullOr(Ids.UnitId),
  actor: Actor,
  actorName: Schema.NullOr(ActorName).annotate({
    description:
      "`null` for `system`, and for an account no longer on the node: its username may belong to someone else by now.",
  }),
  verb: Schema.String,
  detail: Detail,
  operationId: Schema.NullOr(Ids.OperationId),
  requestId: Schema.NullOr(Ids.RequestId),
}).annotate({
  identifier: "HistoryEntry",
  description:
    "One thing that happened, filed under the deepest place it concerns; all three ids `null` for the node itself.",
});
export type HistoryEntry = typeof HistoryEntry.Type;

export const HistoryPage = Schema.Struct({
  cursor: Cursor,
  entries: Schema.Array(HistoryEntry),
  nextBefore: Schema.NullOr(Ids.HistoryEntryId),
}).annotate({
  identifier: "HistoryPage",
  description:
    "Newest first, only what the caller may read. `nextBefore`, passed as `before`, reads on; `null` when nothing older is left.",
});
export type HistoryPage = typeof HistoryPage.Type;
