import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { Cursor } from "./Events.ts";
import * as HistoryVerbs from "./HistoryVerbs.ts";
import * as Ids from "./Ids.ts";
import { listingChoices } from "./Scalars.ts";

export const HistoryCategory = Schema.Literals(HistoryVerbs.categories)
  .annotate({
    identifier: "HistoryCategory",
    description: "Event category. Server events include failures and warnings.",
  })
  .pipe(listingChoices);
export type HistoryCategory = typeof HistoryCategory.Type;

export const HistorySearch = Schema.String.check(
  Schema.isPattern(/\S/u),
  Schema.isMaxLength(HistoryVerbs.SEARCH_LIMIT),
).annotate({
  identifier: "HistorySearch",
  description: "Match actor, project, server, event or detail before pagination.",
});

export const HistoryPerson = Ids.PersonId.annotate({
  identifier: "HistoryPerson",
  description: "Filter to actions by this person or their API tokens.",
});

const Detail = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
);

const ActorName = Schema.Struct({
  name: Schema.String,
  ownerName: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "ActorName",
  description: "Person username, or token name with owner username in `ownerName`.",
});

export const HistoryActor = Schema.Union([
  ...Actor.members,
  Schema.Literal("other-organisation"),
]).annotate({
  identifier: "HistoryActor",
  description: "`person:<id>`, `token:<id>`, `system`, or `other-organisation`.",
});
export type HistoryActor = typeof HistoryActor.Type;

export const HistoryEntry = Schema.Struct({
  id: Ids.HistoryEntryId,
  at: Schema.DateTimeUtcFromString,
  organisationId: Schema.NullOr(Ids.OrgId),
  projectId: Schema.NullOr(Ids.ProjectId),
  unitId: Schema.NullOr(Ids.UnitId),
  actor: HistoryActor,
  actorName: Schema.NullOr(ActorName),
  verb: Schema.String,
  detail: Detail,
  operationId: Schema.NullOr(Ids.OperationId),
}).annotate({
  identifier: "HistoryEntry",
  description: "All three resource IDs are `null` for node-level events.",
});
export type HistoryEntry = typeof HistoryEntry.Type;

export const HistoryPage = Schema.Struct({
  cursor: Cursor,
  entries: Schema.Array(HistoryEntry),
  nextBefore: Schema.NullOr(Ids.HistoryEntryId),
}).annotate({
  identifier: "HistoryPage",
  description: "Newest first. Pass `nextBefore` as `before` for older entries.",
});
export type HistoryPage = typeof HistoryPage.Type;
