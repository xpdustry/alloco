import { Access, History, HistoryVerbs, Ids, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import type * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { page, readableScopes } from "./ScopedPages.ts";

interface HistoryFilter {
  readonly scope: Runtime.Place;
  readonly category?: History.HistoryCategory | undefined;
  readonly search?: string | undefined;
  readonly person?: Ids.PersonId | undefined;
  readonly before?: Ids.HistoryEntryId | undefined;
  readonly limit: number;
}

const EntryRow = Schema.Struct({
  id: Ids.HistoryEntryId,
  at: Schema.DateTimeUtcFromMillis,
  organisationId: Schema.NullOr(Ids.OrgId),
  projectId: Schema.NullOr(Ids.ProjectId),
  unitId: Schema.NullOr(Ids.UnitId),
  actor: History.HistoryActor,
  name: Schema.NullOr(Schema.String),
  ownerName: Schema.NullOr(Schema.String),
  member: Schema.NullOr(Schema.String),
  verb: Schema.String,
  detail: Schema.fromJsonString(History.HistoryEntry.fields.detail),
  operationId: Schema.NullOr(Ids.OperationId),
});

const entryOf = ({
  name,
  ownerName,
  member,
  detail,
  ...entry
}: typeof EntryRow.Type): History.HistoryEntry => ({
  ...entry,
  actorName: name === null ? null : { name, ownerName },
  detail: member === null ? detail : { ...detail, member },
});

// Keep name matching in step with the public actor projection below. A removed person's
// username and their token names must no longer match, even if a name is reused.
const matches = (sql: Query, word: string, scopes: ReadonlyArray<string>) => {
  // SQLite's lower() folds ASCII only. Apply it on both sides so e.g. Équipe
  // typed exactly is not silently changed to a different Unicode string.
  const term = sql`lower(${word})`;
  return sql`(
    instr(lower(i.verb), ${term}) > 0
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
      AND 'project:' || id IN ${sql.in(scopes)}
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
  scopes: ReadonlyArray<string>,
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
    for (const word of new Set(search.split(/\s+/u))) clauses.push(matches(sql, word, scopes));
  }
  return clauses.length === 0 ? sql`1 = 1` : sql.and(clauses);
};

export const list = (principal: PrincipalLoader.Principal, filter: HistoryFilter) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        const sql = yield* ReadSql;
        const { scope, before, limit } = filter;
        const canListMembers =
          (scope === Access.NODE_SCOPE || scope.startsWith("org:")) &&
          (yield* viewer.decide({ action: "member.list", targets: { scope } })).status === "allow";
        const scopes = yield* readableScopes(viewer, scope);
        const { ids, nextBefore } = yield* page({
          from: "history_entry",
          id: Ids.HistoryEntryId,
          scopes,
          where: conditions(sql, filter, scopes, canListMembers),
          before,
          limit,
        });
        const rows = yield* sql`
        SELECT h.id, h.at, h.organisation_id AS organisationId, h.project_id AS projectId,
          h.unit_id AS unitId, h.actor,
          coalesce(p.username, CASE WHEN o.id IS NOT NULL THEN t.name END) AS name,
          o.username AS ownerName, m.username AS member, h.verb, h.detail_json AS detail,
          h.operation_id AS operationId
        FROM history_entry h
        LEFT JOIN person p ON h.actor GLOB 'person:*' AND p.id = substr(h.actor, 8)
          AND p.deactivated_at IS NULL
        LEFT JOIN token t ON h.actor GLOB 'token:*' AND t.id = substr(h.actor, 7)
        LEFT JOIN person o ON o.id = t.person_id AND o.deactivated_at IS NULL
        LEFT JOIN person m ON (h.verb GLOB 'access.member.*' OR h.verb GLOB 'person.view.*')
          AND m.id = json_extract(h.detail_json, '$.personId') AND m.deactivated_at IS NULL
        WHERE ${sql.in("h.id", ids)}
        ORDER BY h.at DESC, h.seq DESC
      `.pipe(Rows.all(EntryRow));
        return { items: Arr.map(rows, entryOf), nextBefore };
      }),
    ),
  );
