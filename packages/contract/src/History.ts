/** Wire schemas for the audit history log, paginated newest first. */
import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import * as HistoryVerbs from "./pure/HistoryVerbs.ts";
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
    "Only what this person did, themselves or through one of their API tokens. Matches nothing once their account is removed.",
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
    "Who `actor` names, as people read it: a person's username, or a token's name with its owner's username in `ownerName`.",
});
export type ActorName = typeof ActorName.Type;

export const HistoryActor = Schema.Union([
  ...Actor.members,
  Schema.Literal("other-organisation"),
]).annotate({
  identifier: "HistoryActor",
  description:
    "Who acted: `person:<id>`, `token:<id>`, `system` for alloco itself, or `other-organisation` for someone in the organisation on the other side of a share, whom this one may not know.",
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
      "`null` for `system` and `other-organisation`, and for an account no longer on the node: its username may belong to someone else by now.",
  }),
  verb: Schema.String,
  detail: Detail,
  operationId: Schema.NullOr(Ids.OperationId),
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
