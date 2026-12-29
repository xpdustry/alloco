/** What the commits of `access/` and `catalog/` share. */
import {
  Access,
  type Errors,
  type Events,
  type History,
  type HistoryVerbs,
  Ids,
  Permissions,
} from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlError } from "effect/sql";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import type { RoleHome } from "./PermissionRules.ts";

/** An organisation, or the node itself: whose roles, invites and history. */
export type Home = Ids.OrgId | typeof Access.NODE_SCOPE;

export const homeScope = (home: Home) =>
  home === Access.NODE_SCOPE ? Access.NODE_SCOPE : Access.orgScope(home);

export const targetOf = (home: Home): RoleHome =>
  home === Access.NODE_SCOPE ? { scope: Access.NODE_SCOPE } : { org: home };

/** `home` as `organisation_id` columns hold it. */
export const homeColumn = (home: Home) => (home === Access.NODE_SCOPE ? null : home);

/** Turns a broken unique index into a conflict. */
export const orTaken =
  (detail: string, code: Errors.ConflictCode = "already_exists") =>
  <A, E, R>(write: Effect.Effect<A, E, R>) =>
    Effect.catchIf(
      write,
      (error) => SqlError.isSqlError(error) && error.reason._tag === "UniqueViolation",
      () => Conflict.make({ code, detail }),
    );

export const stale = (what: string, expected: number) =>
  Conflict.make({
    code: "stale_revision",
    detail: `${what} changed since revision ${expected}. Reload and retry.`,
  });

/** Tells whoever reads `scope` that something of `kind` changed there. */
export const changed = (
  kind: Events.ResourceKind,
  scope: Events.EventScope,
  resourceId: Ids.AnyId | null,
  revision: number | null = null,
) =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    resourceChanged({ kind, scope, resourceId, revision, now }),
  );

const encodeDetail = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
  ),
);

/** Files a history entry with the change it tells of. Only its ID goes on the live stream. */
export const file = Effect.fn("History.file")(function* (entry: {
  readonly actor: History.HistoryActor;
  readonly home: Home;
  readonly project?: Ids.ProjectId;
  readonly unit?: Ids.UnitId;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Readonly<Record<string, string | boolean>>;
  /** Who hears of it; the home's readers when left out. */
  readonly scope?: Events.EventScope;
  /** Now, when left out. */
  readonly at?: number;
}) {
  const sql = yield* WriteSql;
  const id = yield* Ids.make("aud");
  const at = entry.at ?? (yield* Clock.currentTimeMillis);
  yield* sql`
    INSERT INTO history_entry
      (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json)
    VALUES (${id}, ${at}, ${homeColumn(entry.home)}, ${entry.project ?? null}, ${entry.unit ?? null},
      ${entry.actor}, ${entry.verb}, ${yield* Effect.orDie(encodeDetail(entry.detail))})
  `;
  const appended: Events.EventDraft = {
    type: "history.appended",
    at: DateTime.makeUnsafe(at),
    scope: entry.scope ?? homeScope(entry.home),
    resourceId: id,
    revision: null,
    data: { entryId: id },
  };
  return appended;
});

/** Everything of the node itself, and every say over who holds what. */
const ADMIN = [
  ...Permissions.NODE_ONLY,
  "members.read",
  "members.manage",
  "roles.manage",
  "shares.manage",
];

/** Active people who can still hand anyone anything: with none left, nobody ever could again. */
const nodeAdmins = ReadSql.use(
  (sql) => sql`
    SELECT count(*) AS count FROM person p
    JOIN membership m ON m.person_id = p.id AND m.scope = 'node'
    JOIN role r ON r.id = m.role_id AND r.deleted_at IS NULL
    WHERE p.disabled_at IS NULL AND p.deactivated_at IS NULL
      AND (SELECT count(DISTINCT value) FROM json_each(r.permissions_json)
        WHERE ${sql.in("value", ADMIN)}) = ${ADMIN.length}
  `,
).pipe(Rows.count);

/** Runs `change` in the caller's transaction and fails it whole if it took the node's last admin. */
export const keepingAdmin = Effect.fn("Access.keepingAdmin")(function* <A, E, R>(
  change: Effect.Effect<A, E, R>,
) {
  const before = yield* nodeAdmins;
  const result = yield* change;
  if (before > 0 && (yield* nodeAdmins) === 0) {
    return yield* Conflict.make({
      code: "last_node_admin",
      detail:
        "This would leave the node with no admin. Give another person Node Admin, or a role with every permission of the node and of access, on the node first.",
    });
  }
  return result;
});
