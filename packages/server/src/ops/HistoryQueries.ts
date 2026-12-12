import { Access, History, Ids, type Runtime } from "@alloco/contract";
import { HistoryVerbs } from "@alloco/contract/pure";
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
  readonly category?: History.HistoryCategory | undefined;
  readonly search?: string | undefined;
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
});
type EntryRow = typeof EntryRow.Type;

const HISTORY: Filed = { table: "history_entry", scope: "place", at: "at" };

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
});

// Also accept the words people see in Activity, not only the journal verb.
const phrases: Partial<Record<HistoryVerbs.Verb, string>> = {
  "unit.created": "created server with auto-start",
  "unit.start": "requested start of started",
  "unit.start.now": "started without waiting for dependencies",
  "unit.start.waitTimedOut": "started without dependencies not ready in time",
  "unit.start.failed": "failed to start startup failed",
  "unit.ready.timedOut": "stopped waiting for ready timed out",
  "unit.stop": "requested stop of stopped",
  "unit.redeploy": "requested redeploy of redeployed on a new image digest",
  "unit.exec": "ran a command in commands",
  "unit.halted": "halted crash crashes crashed exit code",
  "unit.exited.unknown": "lost track of as it exited",
  "unit.stopped.diskLimit": "stopped disk limit exceeded",
  "person.created": "created an account",
  "person.updated": "updated an account",
  "person.passwordReset": "reset an account password",
  "person.signedOut": "signed an account out of all sessions",
  "domain.verified.approved": "verified approved by node policy",
  "domain.verified.manually": "verified without proof",
  "domain.routing.changed": "changed where requests go",
  "volume.export": "exported volume",
  "volume.import": "imported an archive into volume",
  "operation.recovered": "resolved a stuck operation",
  "system.backup.created": "backed up the alloco database",
  "system.restore.credentialsRevoked": "revoked session api token and invite database restored",
};

// Restarts are recorded as stop/start. The place index finds the preceding
// event on just this server, before any search terms hide either half.
const restartMatch = (sql: SqlClient.SqlClient) => sql`(
  (i.verb = 'unit.stop' AND json_extract(i.detail_json, '$.reason') = 'Restarting.')
  OR (i.verb = 'unit.start' AND (
    SELECT prev.verb = 'unit.stop' AND json_extract(prev.detail_json, '$.reason') = 'Restarting.'
      AND prev.actor = i.actor AND prev.operation_id IS i.operation_id
    FROM history_entry prev
    WHERE prev.place = i.place AND (prev.at, prev.id) < (i.at, i.id)
      AND prev.at >= i.at - 660000
    ORDER BY prev.at DESC, prev.id DESC LIMIT 1
  ))
)`;

// Keep name matching in step with the public actor projection below. A removed person's
// username and their token names must no longer match, even if a name is reused.
const matches = (sql: SqlClient.SqlClient, word: string, allowedJson: string) => {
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
    OR i.actor IN (
      SELECT 'person:' || id FROM person
      WHERE deactivated_at IS NULL AND instr(lower(username), ${term}) > 0
      UNION ALL
      SELECT 'token:' || t.id FROM token t JOIN person o ON o.id = t.person_id
      WHERE o.deactivated_at IS NULL AND
        (instr(lower(t.name), ${term}) > 0 OR instr(lower(o.username), ${term}) > 0)
    )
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

const conditions = (sql: SqlClient.SqlClient, filter: HistoryFilter, allowedJson: string) => {
  const clauses = [];
  if (filter.category !== undefined)
    clauses.push(sql.in("verb", HistoryVerbs.byCategory[filter.category]));
  const search = filter.search?.trim();
  if (search !== undefined && search !== "") {
    for (const word of new Set(search.split(/\s+/u))) clauses.push(matches(sql, word, allowedJson));
  }
  return clauses.length === 0 ? sql`1 = 1` : sql.and(clauses);
};

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const load = (filter: HistoryFilter) => (allowedJson: string, limit: number) =>
    SqlClient.SqlClient.use((sql) =>
      Effect.gen(function* () {
        const ids = yield* newestPerScope(
          HISTORY,
          allowedJson,
          filter.before,
          conditions(sql, filter, allowedJson),
          limit,
        );
        if (Option.isNone(ids)) return [];
        return yield* sql`
          SELECT h.id, h.at, h.organisation_id, h.project_id, h.unit_id, h.actor,
            coalesce(p.username, CASE WHEN o.id IS NOT NULL THEN t.name END) AS actor_name,
            o.username AS actor_owner_name,
            h.verb, h.detail_json, h.operation_id
          FROM json_each(${allowedJson}) AS s
          JOIN history_entry h ON h.id IN (${ids.value})
          LEFT JOIN person p ON h.actor GLOB 'person:*' AND p.id = substr(h.actor, 8)
            AND p.deactivated_at IS NULL
          LEFT JOIN token t ON h.actor GLOB 'token:*' AND t.id = substr(h.actor, 7)
          LEFT JOIN person o ON o.id = t.person_id AND o.deactivated_at IS NULL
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
