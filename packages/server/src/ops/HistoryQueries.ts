import { Access, History, HistoryVerbs, Ids, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Authorizer, type ReadFailure, type Seen } from "#access/Authorizer.ts";
import type * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { type Filed, newestPerScope, type Page, scopedPage } from "./OperationQueries.ts";

interface HistoryFilter {
  readonly scope: Runtime.Place;
  readonly category?: History.HistoryCategory | undefined;
  readonly search?: string | undefined;
  readonly person?: Ids.PersonId | undefined;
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
  actor: History.HistoryActor,
  actor_name: Schema.NullOr(Schema.String),
  member_name: Schema.NullOr(Schema.String),
  actor_owner_name: Schema.NullOr(Schema.String),
  verb: Schema.String,
  detail_json: Schema.fromJsonString(History.HistoryEntry.fields.detail),
  operation_id: Schema.NullOr(Ids.OperationId),
});
type EntryRow = typeof EntryRow.Type;

const HISTORY: Filed = { table: "history_entry", scope: "place", at: "at", tie: "seq" };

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
  detail:
    row.member_name === null ? row.detail_json : { ...row.detail_json, member: row.member_name },
  operationId: row.operation_id,
});

// Also accept the words people see in Activity, not only the journal verb.
const phrases: Partial<Record<HistoryVerbs.Verb, string>> = {
  "unit.created": "created server with auto-start",
  "unit.updated": "changed settings of resized renamed moved revision process",
  "unit.start": "requested start of started",
  "unit.start.now": "started without waiting for dependencies",
  "unit.start.waitTimedOut": "started without dependencies not ready in time",
  "unit.start.failed": "failed to start startup failed",
  "unit.ready.timedOut": "stopped waiting for ready timed out",
  "unit.stop": "requested stop of stopped",
  "unit.deploy": "deployed a new image commit undo undid went back to the previous image",
  "unit.console.sent": "sent console commands to",
  "unit.exec": "ran a command in commands",
  "unit.forward": "forwarded a port of commands",
  "unit.halted": "halted crash crashes crashed exit code",
  "unit.exited.unknown": "lost track of as it exited",
  "unit.stopped.diskLimit": "stopped disk limit exceeded",
  "access.invite.created": "created invite invitation",
  "access.invite.accepted": "accepted invite invitation",
  "access.invite.withdrawn": "withdrew withdrawn revoked revoke invite invitation",
  "access.invite.removed": "removed finished invite invitation",
  "access.invites.cleared": "cleared finished invites invitations",
  "access.member.granted": "granted role to",
  "access.member.updated": "changed role access for",
  "access.member.removed": "removed role from",
  "access.role.created": "created role",
  "access.role.updated": "changed role",
  "access.role.deleted": "deleted role",
  "access.share.created": "shared with",
  "access.share.revoked": "stopped sharing with",
  "access.token.created": "created api token",
  "access.token.updated": "changed renamed api token grants expiry extended",
  "access.token.revoked": "revoked api token",
  "access.exec.lost": "lost run commands in the container",
  "person.created": "created an account",
  "person.updated": "updated an account",
  "person.passwordReset": "reset an account password",
  "person.signedOut": "signed an account out of all sessions",
  "person.view.started": "started viewing as",
  "person.view.ended": "stopped viewing as",
  "domain.verified.approved": "verified approved by node policy",
  "domain.verified.manually": "verified without proof",
  "domain.routing.changed": "changed where requests go",
  "volume.export": "exported volume",
  "volume.acceptDirectory": "accepted the directory of volume",
  "volume.acceptFiles": "accepted files in volume",
  "volume.import": "imported an archive into volume",
  "operation.recovered": "resolved a stuck operation",
  "system.backup.created": "backed up the alloco database",
  "system.restore.credentialsRevoked": "revoked session api token and invite database restored",
};

// Restarts are recorded as stop/start. The place index finds the preceding
// event on just this server, before any search terms hide either half.
const restartMatch = (sql: Query) => sql`(
  (i.verb = 'unit.stop' AND json_extract(i.detail_json, '$.reason') = 'Restarting.')
  OR (i.verb = 'unit.start' AND (
    SELECT prev.verb = 'unit.stop' AND json_extract(prev.detail_json, '$.reason') = 'Restarting.'
      AND prev.actor = i.actor AND prev.operation_id IS i.operation_id
    FROM history_entry prev
    WHERE prev.place = i.place AND (prev.at, prev.seq) < (i.at, i.seq)
      AND prev.at >= i.at - 660000
    ORDER BY prev.at DESC, prev.seq DESC LIMIT 1
  ))
)`;

// Keep name matching in step with the public actor projection below. A removed person's
// username and their token names must no longer match, even if a name is reused.
const matches = (sql: Query, word: string, allowedJson: string) => {
  // SQLite's lower() folds ASCII only. Apply it on both sides so e.g. Équipe
  // typed exactly is not silently changed to a different Unicode string.
  const term = sql`lower(${word})`;
  const needle = word.toLowerCase();
  const extra = Object.entries(phrases)
    .filter(([, phrase]) => phrase.includes(needle))
    .map(([verb]) => verb);
  const restarts = needle === "restart" || needle === "restarted" || needle === "restarting";
  return sql`(
    instr(lower(i.verb), ${term}) > 0
    OR ${extra.length === 0 ? sql`0` : sql.in("verb", extra)}
    OR ${restarts ? restartMatch(sql) : sql`0`}
    OR (i.actor = 'system' AND instr('alloco system', ${term}) > 0)
    OR (i.actor = 'other-organisation' AND instr('the other organisation', ${term}) > 0)
    OR i.actor IN (
      SELECT 'person:' || id FROM person
      WHERE deactivated_at IS NULL AND instr(lower(username), ${term}) > 0
      UNION ALL
      SELECT 'token:' || t.id FROM token t JOIN person o ON o.id = t.person_id
      WHERE o.deactivated_at IS NULL AND
        (instr(lower(t.name), ${term}) > 0 OR instr(lower(o.username), ${term}) > 0)
    )
    OR ((i.verb GLOB 'access.member.*' OR i.verb GLOB 'person.view.*') AND json_extract(i.detail_json, '$.personId') IN (
      SELECT id FROM person WHERE deactivated_at IS NULL AND instr(lower(username), ${term}) > 0
    ))
    OR i.unit_id IN (
      SELECT id FROM unit WHERE deleted_at IS NULL AND instr(lower(name), ${term}) > 0
    )
    OR i.project_id IN (
      SELECT id FROM project WHERE deleted_at IS NULL AND instr(lower(name), ${term}) > 0
      AND 'project:' || id IN (SELECT value FROM json_each(${allowedJson}))
    )
    OR (i.detail_json != '{}' AND EXISTS (SELECT 1 FROM json_each(i.detail_json) d WHERE instr(lower(d.value), ${term}) > 0))
  )`;
};

// Whose token an entry's actor is shows only as its owner's name, and no longer once they are
// removed. A removed person therefore matches nothing, or their ID would still tie the two.
const doneBy = (sql: Query, person: Ids.PersonId) => sql`i.actor IN (
  SELECT 'person:' || id FROM person WHERE id = ${person} AND deactivated_at IS NULL
  UNION ALL
  SELECT 'token:' || t.id FROM token t JOIN person o ON o.id = t.person_id
  WHERE o.id = ${person} AND o.deactivated_at IS NULL
)`;

const conditions = (
  sql: Query,
  filter: HistoryFilter,
  allowedJson: string,
  canListMembers: boolean,
) => {
  const clauses = [];
  // Grant changes are filed only on their organisation or on the node. Apply visibility
  // before search and pagination so a hidden change never displaces a visible result.
  if (!canListMembers) clauses.push(sql`i.verb NOT GLOB 'access.*' AND i.verb NOT GLOB 'person.*'`);
  if (filter.category !== undefined)
    clauses.push(sql.in("verb", HistoryVerbs.byCategory[filter.category]));
  if (filter.person !== undefined) clauses.push(doneBy(sql, filter.person));
  const search = filter.search?.trim();
  if (search !== undefined && search !== "") {
    for (const word of new Set(search.split(/\s+/u))) clauses.push(matches(sql, word, allowedJson));
  }
  return clauses.length === 0 ? sql`1 = 1` : sql.and(clauses);
};

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const load =
    (filter: HistoryFilter, canListMembers: boolean) => (allowedJson: string, limit: number) =>
      ReadSql.use((sql) =>
        Effect.gen(function* () {
          const ids = yield* newestPerScope(
            HISTORY,
            allowedJson,
            filter.before,
            conditions(sql, filter, allowedJson, canListMembers),
            limit,
          );
          if (Option.isNone(ids)) return [];
          return yield* sql`
          SELECT h.id, h.at, h.organisation_id, h.project_id, h.unit_id, h.actor,
            coalesce(p.username, CASE WHEN o.id IS NOT NULL THEN t.name END) AS actor_name,
            o.username AS actor_owner_name, m.username AS member_name,
            h.verb, h.detail_json, h.operation_id
          FROM json_each(${allowedJson}) AS s
          JOIN history_entry h ON h.id IN (${ids.value})
          LEFT JOIN person p ON h.actor GLOB 'person:*' AND p.id = substr(h.actor, 8)
            AND p.deactivated_at IS NULL
          LEFT JOIN token t ON h.actor GLOB 'token:*' AND t.id = substr(h.actor, 7)
          LEFT JOIN person o ON o.id = t.person_id AND o.deactivated_at IS NULL
          LEFT JOIN person m ON (h.verb GLOB 'access.member.*' OR h.verb GLOB 'person.view.*')
            AND m.id = json_extract(h.detail_json, '$.personId') AND m.deactivated_at IS NULL
          ORDER BY h.at DESC, h.seq DESC LIMIT ${limit}
        `.pipe(Rows.all(EntryRow));
        }),
      );

  const list: Shape["list"] = (principal, filter) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const { scope } = filter;
        const canListMembers =
          (scope === Access.NODE_SCOPE || scope.startsWith("org:")) &&
          (yield* viewer.decide({ action: "member.list", targets: { scope } })).status === "allow";
        const page = yield* scopedPage(viewer, scope, load(filter, canListMembers), filter.limit);
        return { items: Arr.map(page.items, entryOf), nextBefore: page.nextBefore };
      }),
    );

  return HistoryQueries.of({ list });
});

export const layer = Layer.effect(HistoryQueries, make);
