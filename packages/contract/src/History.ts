import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { Cursor } from "./Events.ts";
import * as HistoryVerbs from "./HistoryVerbs.ts";
import * as Ids from "./Ids.ts";
import { listingChoices } from "./Scalars.ts";

export const HistoryCategory = Schema.Literals(HistoryVerbs.categories)
  .annotate({
    identifier: "HistoryCategory",
    description: "Filter events by type. Server events include failures and warnings.",
  })
  .pipe(listingChoices);
export type HistoryCategory = typeof HistoryCategory.Type;

export const HistorySearch = Schema.String.check(
  Schema.isPattern(/\S/u),
  Schema.isMaxLength(HistoryVerbs.SEARCH_LIMIT),
).annotate({
  identifier: "HistorySearch",
  description: "Match an actor, project, server, event or recorded detail before pagination.",
});

export const HistoryPerson = Ids.PersonId.annotate({
  identifier: "HistoryPerson",
  description:
    "Filter to actions performed by this person directly or via their API tokens. Returns no entries after the account is removed.",
});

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
    "Display name for `actor`: a person's username, or a token's name with its owner's username in `ownerName`.",
});
export type ActorName = typeof ActorName.Type;

export const HistoryActor = Schema.Union([
  ...Actor.members,
  Schema.Literal("other-organisation"),
]).annotate({
  identifier: "HistoryActor",
  description:
    "Actor that performed the action: `person:<id>`, `token:<id>`, `system`, or `other-organisation` for cross-organisation share activity.",
});
export type HistoryActor = typeof HistoryActor.Type;

export const HistoryEntry = Schema.Struct({
  id: Ids.HistoryEntryId,
  at: Schema.DateTimeUtcFromString,
  organisationId: Schema.NullOr(Ids.OrgId),
  projectId: Schema.NullOr(Ids.ProjectId),
  unitId: Schema.NullOr(Ids.UnitId),
  actor: HistoryActor,
  actorName: Schema.NullOr(ActorName).annotate({
    description:
      "Display name for `actor`, or `null` for `system`, `other-organisation`, or deleted accounts.",
  }),
  verb: Schema.String,
  detail: Detail,
  operationId: Schema.NullOr(Ids.OperationId),
}).annotate({
  identifier: "HistoryEntry",
  description:
    "Single audit log entry scoped to the most specific affected resource. All three resource IDs are `null` for node-level events.",
});
export type HistoryEntry = typeof HistoryEntry.Type;

export const HistoryPage = Schema.Struct({
  cursor: Cursor,
  entries: Schema.Array(HistoryEntry),
  nextBefore: Schema.NullOr(Ids.HistoryEntryId),
}).annotate({
  identifier: "HistoryPage",
  description:
    "Audit log entries visible to the caller, newest first. Pass `nextBefore` as `before` to fetch older entries; `null` means there are no more.",
});
export type HistoryPage = typeof HistoryPage.Type;
