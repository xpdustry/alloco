import { Access, type Events, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "#store/Rows.ts";

import { append } from "./AccessHistory.ts";
import * as PermissionMatrix from "./PermissionMatrix.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";

const FiledShareRow = Schema.Struct({
  scope: Access.Share.fields.scope,
  server: Schema.String,
  source: Ids.OrgId,
  source_name: Schema.String,
  source_deleted: Schema.Int,
  receiver: Ids.OrgId,
  receiver_deleted: Schema.Int,
  revoked_at: Schema.NullOr(Schema.Int),
});

const isPersonId = Schema.is(Ids.PersonId);
const isTokenId = Schema.is(Ids.TokenId);

/** The organisations `actor` is a member of at `at`; none once the account or token is gone. */
const seenBy = Effect.fn("ShareHistory.seenBy")(function* (actor: Access.Actor, at: number) {
  if (actor === "system") return "all";
  const nowhere: ReadonlySet<Ids.OrgId> = new Set();
  const id = actor.slice(actor.indexOf(":") + 1);
  if (isPersonId(id)) {
    const holder = yield* PrincipalLoader.loadPerson(id);
    return holder === undefined
      ? nowhere
      : PermissionMatrix.organisationsSeen({ kind: "person", holder });
  }
  if (!isTokenId(id)) return nowhere;
  return yield* PrincipalLoader.loadSubject({ kind: "token", id }, at).pipe(
    Effect.map(({ subject }) => PermissionMatrix.organisationsSeen(subject)),
    Effect.catchTags({ Unauthenticated: () => Effect.succeed(nowhere) }),
  );
});

/**
 * Files the start or end of `shares` in both organisations, but for a deleted one. Either side can
 * end a share alone, so one the actor is not a member of learns that the other organisation did it,
 * never the account or token. A token is a member only where both its grants and its owner are.
 * `acting` always learns who it was: a delete can finish after whoever asked for it lost their
 * access. A share of no known server files nothing, so it never keeps a place from being deleted.
 */
export const file = Effect.fn("ShareHistory.file")(function* (change: {
  readonly shares: ReadonlyArray<Ids.ShareId>;
  readonly actor: Access.Actor;
  readonly at: number;
  readonly acting?: Ids.OrgId;
  readonly because?: "server_deleted" | "organisation_deleted";
}) {
  const events: Array<Events.EventDraft> = [];
  const { actor, at, acting, because } = change;
  if (change.shares.length === 0) return events;
  const sql = yield* SqlClient.SqlClient;
  const seen = yield* seenBy(actor, at);
  for (const shareId of change.shares) {
    const found = yield* sql`
      SELECT s.scope, u.name AS server, s.revoked_at,
        source.id AS source, source.name AS source_name,
        source.deleted_at IS NOT NULL AS source_deleted,
        receiver.id AS receiver, receiver.deleted_at IS NOT NULL AS receiver_deleted
      FROM share s
      JOIN unit u ON u.id = substr(s.scope, length('unit:') + 1)
      JOIN organisation source ON source.id = s.source_organisation_id
      JOIN organisation receiver ON receiver.id = s.receiving_organisation_id
      WHERE s.id = ${shareId} AND s.scope LIKE 'unit:%'
    `.pipe(Rows.oneOption(FiledShareRow));
    if (Option.isNone(found)) continue;
    const share = found.value;
    const homes = [
      { org: share.source, deleted: share.source_deleted === 1 },
      { org: share.receiver, deleted: share.receiver_deleted === 1 },
    ];
    for (const { org, deleted } of homes) {
      if (deleted) continue;
      const known = org === acting || seen === "all" || seen.has(org);
      const filed = yield* append({
        home: org,
        at,
        actor: known ? actor : "other-organisation",
        verb: share.revoked_at === null ? "access.share.created" : "access.share.revoked",
        detail: {
          shareId,
          scope: share.scope,
          server: share.server,
          sourceOrganisationId: share.source,
          receivingOrganisationId: share.receiver,
          ...(org === share.receiver ? { sourceOrganisation: share.source_name } : {}),
          ...(because === undefined ? {} : { because }),
        },
      });
      events.push(filed);
    }
  }
  return events;
});
