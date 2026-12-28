/**
 * Reads of the alerts a caller may see, and the two things a caller does to one: acknowledge it
 * and resolve it. Whoever may read operations on an alert's scope reads it; changing it takes
 * `power.control` where it is filed, or the node's own rule for an alert about the node.
 *
 * Only someone who can save the master key sees its alert. Confirming the backup resolves it.
 * An alert filed on a person's own account is theirs alone, as their tokens are: they read it and
 * change it signed in as themselves. A token of theirs reads only the one about itself, and
 * someone seeing the node as them reads none.
 */
import { Access, Alerts as Wire, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { Forbidden } from "#access/AccessErrors.ts";
import * as Policy from "#access/AccessPolicy.ts";
import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type Seen,
  type Viewer,
} from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import * as Alerts from "./AlertService.ts";
import {
  deletedUnitProject,
  type Filed,
  newestPerScope,
  type Page,
  pageOver,
  readsOperationsOn,
  scopedPage,
  scopesWithin,
} from "./OperationQueries.ts";

interface AlertFilter {
  readonly scope?: Wire.AlertScope | undefined;
  readonly state?: Wire.AlertState | undefined;
  readonly before?: Ids.AlertId | undefined;
  readonly limit: number;
}

interface Shape {
  readonly notifications: (
    principal: PrincipalLoader.Principal,
    orgId: Ids.OrgId | undefined,
  ) => Effect.Effect<Seen<Omit<Wire.Notifications, "cursor">>, ReadFailure>;
  readonly list: (
    principal: PrincipalLoader.Principal,
    filter: AlertFilter,
  ) => Effect.Effect<Seen<Page<Wire.Alert, Ids.AlertId>>, ReadFailure>;
  /**
   * Marks the alert seen by the caller; it stays open. Not found to whoever may not read it;
   * whoever may, and lacks the write, is refused.
   */
  readonly acknowledge: Change;
  /** Ends an alert by hand unless its condition requires confirmation. */
  readonly resolve: Change;
}

type Action = "acknowledge" | "resolve";

type Change = (
  principal: PrincipalLoader.Principal,
  id: Ids.AlertId,
) => Effect.Effect<Wire.Alert, RunFailure<NotFound>>;

export class AlertQueries extends Context.Service<AlertQueries, Shape>()(
  "alloco/ops/AlertQueries",
) {}

const ALERTS: Filed = { table: "alert", scope: "scope", at: "raised_at", tie: "id" };
const IdRow = Schema.Struct({ id: Ids.AlertId });
const FiledRow = Schema.Struct({
  kind: Wire.AlertKind,
  scope: Wire.AlertScope,
  subject: Schema.String,
});

/** The caller's own account, where its alerts are filed: none for someone seeing it as another. */
const ownScope = (viewer: Viewer) =>
  viewer.viewing === null ? (`person:${viewer.actor.personId}` as const) : undefined;

type Personal = Extract<Wire.AlertScope, `person:${string}`>;

const isPersonal = (scope: string): scope is Personal => scope.startsWith("person:");

/** Whether `viewer` reads the alert about `subject` filed on `scope`, a person's own account. */
export const readsPersonal = (viewer: Viewer, scope: string, subject: string) =>
  scope === ownScope(viewer) &&
  (viewer.actor.kind === "person" || subject === `token:${viewer.actor.tokenId}`);

export const readsKeyAlert = (viewer: Viewer) =>
  viewer.viewing === null
    ? Effect.map(
        viewer.decide({ action: "masterKey.manage", targets: {} }),
        ({ status }) => status === "allow",
      )
    : Effect.succeed(false);

const visibleAlerts = Effect.fn("AlertQueries.visibleAlerts")(function* (viewer: Viewer) {
  const sql = yield* ReadSql;
  const personal =
    viewer.actor.kind === "token"
      ? sql`(i.scope NOT GLOB 'person:*' OR i.subject = ${`token:${viewer.actor.tokenId}`})`
      : sql`1 = 1`;
  const key = (yield* readsKeyAlert(viewer))
    ? sql`1 = 1`
    : sql`i.kind <> 'master_key_not_backed_up'`;
  return sql.and([personal, key]);
});

const loadPage = (filter: AlertFilter, viewer: Viewer) => (allowedJson: string, limit: number) =>
  ReadSql.use((sql) =>
    Effect.gen(function* () {
      const state =
        filter.state === undefined
          ? sql`1 = 1`
          : filter.state === "open"
            ? sql`i.resolved_at IS NULL`
            : sql`i.resolved_at IS NOT NULL`;
      const visible = yield* visibleAlerts(viewer);
      const ids = yield* newestPerScope(ALERTS, allowedJson, filter.before, state, limit, visible);
      if (Option.isNone(ids)) return [];
      return yield* sql`
          SELECT a.id FROM json_each(${allowedJson}) AS s
          JOIN alert a ON a.id IN (${ids.value})
          ORDER BY a.raised_at DESC, a.id DESC LIMIT ${limit}
        `.pipe(Rows.all(IdRow));
    }),
  );

const ReceiverRow = Schema.Struct({ org: Ids.OrgId });

/**
 * A unit is named to whoever sees its name elsewhere right now: anyone it is within reach of, and
 * whoever lists the shares of an organisation it is shared with.
 */
const seesOf =
  (viewer: Viewer): Alerts.Sees =>
  (unit) =>
    Effect.gen(function* () {
      const scope = Access.unitScope(unit);
      if ((yield* viewer.reach(scope)) !== "none") return true;
      const sql = yield* ReadSql;
      const receivers = yield* sql`
        SELECT receiving_organisation_id AS org FROM share
        WHERE scope = ${scope} AND revoked_at IS NULL
      `.pipe(Rows.all(ReceiverRow));
      for (const { org } of receivers) {
        const decided = yield* viewer.decide({ action: "share.list", targets: { org } });
        if (decided.status === "allow") return true;
      }
      return false;
    });

/**
 * Where a change to the alert is weighed: its scope, or the project of a deleted unit it is filed
 * on. Fails as not found for an alert the viewer may not read, as for one that does not exist.
 */
const weighedOn = Effect.fn("AlertQueries.weighedOn")(function* (
  viewer: Viewer,
  id: Ids.AlertId,
  action: Action,
) {
  const sql = yield* ReadSql;
  const found = yield* sql`SELECT kind, scope, subject FROM alert WHERE id = ${id}`.pipe(
    Rows.oneOption(FiledRow),
  );
  if (Option.isNone(found)) return yield* NotFound.make({ resource: id });
  const { kind, scope, subject } = found.value;
  if (kind === "master_key_not_backed_up") {
    if (!(yield* readsKeyAlert(viewer))) return yield* NotFound.make({ resource: id });
    if (action === "resolve") {
      return yield* Forbidden.make({
        action: "node.alerts.update",
        reason: "Confirm the master key backup to resolve this alert.",
        missing: [],
      });
    }
  }
  const reads = isPersonal(scope)
    ? readsPersonal(viewer, scope, subject)
    : yield* readsOperationsOn(viewer, scope);
  if (!reads) return yield* NotFound.make({ resource: id });
  if (scope === "node" || isPersonal(scope)) return scope;
  const place = Access.parseScope(scope);
  if (place.kind !== "unit") return scope;
  const deleted = yield* deletedUnitProject(place.id);
  return Option.match(deleted, {
    onNone: () => scope,
    onSome: (unit) => Access.projectScope(unit.project_id),
  });
});

const LIMIT = 25;
const NotificationId = Schema.Struct({ id: Ids.AlertId, unseen: Schema.Int });
const Stuck = Schema.Struct({
  ...Wire.NotificationOperation.fields,
  createdAt: Schema.DateTimeUtcFromMillis,
  total: Schema.Int,
});

const notificationScopes = Effect.fn("AlertQueries.notificationScopes")(function* (
  viewer: Viewer,
  orgId: Ids.OrgId,
) {
  const sql = yield* ReadSql;
  const pending = yield* sql`
    SELECT scope FROM alert WHERE resolved_at IS NULL AND scope <> 'node' AND scope NOT GLOB 'person:*'
    UNION SELECT scope FROM operation WHERE state = 'needs_attention' AND finished_at IS NULL
  `.pipe(Rows.all(Schema.Struct({ scope: Schema.String })));
  if (pending.length === 0) return [];
  const scopes = yield* scopesWithin(Access.orgScope(orgId));
  const within = new Set(scopes);
  const allowed: Array<string> = [];
  for (const { scope } of pending) {
    if (within.has(scope) && (yield* readsOperationsOn(viewer, scope))) allowed.push(scope);
  }
  return allowed;
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const notifications: Shape["notifications"] = (principal, orgId) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const sql = yield* ReadSql;
        const org = orgId === undefined ? [] : yield* notificationScopes(viewer, orgId);
        const own = ownScope(viewer);
        const scopes = [...org];
        if (own !== undefined) scopes.push(own);
        if (yield* readsOperationsOn(viewer, "node")) scopes.push("node");
        const visible = yield* visibleAlerts(viewer);
        const ids = yield* sql`
          SELECT id, unseen FROM (
            SELECT id, sum(acknowledged_at IS NULL) OVER () AS unseen,
              row_number() OVER (
                PARTITION BY CASE WHEN scope = 'node' OR scope GLOB 'person:*' THEN scope ELSE 'org' END
                ORDER BY kind = 'master_key_not_backed_up' DESC, acknowledged_at IS NULL DESC,
                  severity = 'critical' DESC, raised_at DESC, id DESC
              ) AS position
            FROM alert i WHERE resolved_at IS NULL AND ${sql.in("scope", scopes)} AND ${visible}
          ) WHERE position <= ${LIMIT}
        `.pipe(Rows.all(NotificationId));
        const stuck =
          org.length === 0
            ? []
            : yield* sql`
                SELECT id, kind, scope, created_at AS createdAt, count(*) OVER () AS total
                FROM operation WHERE state = 'needs_attention' AND finished_at IS NULL
                  AND ${sql.in("scope", org)}
                ORDER BY created_at DESC, id DESC LIMIT ${LIMIT}
              `.pipe(Rows.all(Stuck));
        return {
          alerts: yield* Alerts.byIds(
            Arr.map(ids, (row) => row.id),
            seesOf(viewer),
          ),
          operations: Arr.map(stuck, (operation) => Struct.omit(operation, ["total"])),
          unseen: (ids[0]?.unseen ?? 0) + (stuck[0]?.total ?? 0),
        };
      }),
    );

  const list: Shape["list"] = (principal, filter) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const own = ownScope(viewer);
        const load = loadPage(filter, viewer);
        const page =
          filter.scope !== undefined && isPersonal(filter.scope)
            ? yield* pageOver(filter.scope === own ? [own] : [], load, filter.limit)
            : yield* scopedPage(
                viewer,
                filter.scope,
                load,
                filter.limit,
                filter.scope === undefined && own !== undefined ? [own] : [],
              );
        const items = yield* Alerts.byIds(
          Arr.map(page.items, (row) => row.id),
          seesOf(viewer),
        );
        return { items, nextBefore: page.nextBefore };
      }),
    );

  /**
   * Commits a change to the alert for a caller who may read it and holds the write. The read is
   * settled first, so an alert the caller cannot read is not found whatever else they hold, and
   * again in the commit that decides the write: a revocation committed meanwhile leaves the alert
   * as it was.
   */
  const changing =
    (action: Action): Change =>
    (principal, id) =>
      Effect.gen(function* () {
        const { value: scope } = yield* authorizer.read(principal, (viewer) =>
          weighedOn(viewer, id, action),
        );
        const apply = Effect.fn("AlertQueries.apply")(function* (proof: {
          readonly actor: PrincipalLoader.Caller;
        }) {
          const now = yield* Clock.currentTimeMillis;
          const loaded = yield* PrincipalLoader.loadSubject(principal, now);
          // The read above filed what this one leans on.
          const viewer = yield* Policy.viewerOf(loaded, now);
          yield* weighedOn(viewer, id, action);
          const events =
            action === "acknowledge"
              ? yield* Alerts.acknowledge(id, PrincipalLoader.actorKey(proof.actor), now)
              : yield* Alerts.resolveById(id, now);
          const found = yield* Alerts.byIds([id], seesOf(viewer));
          const after = Arr.head(found);
          if (Option.isNone(after)) return yield* NotFound.make({ resource: id });
          return { result: after.value, events };
        });
        if (scope === "node") {
          return yield* authorizer.run(principal, "node.alerts.update", { resource: id }, apply);
        }
        return yield* isPersonal(scope)
          ? authorizer.run(principal, "alert.updateOwn", { resource: id }, apply)
          : authorizer.run(principal, "alert.update", { scope, resource: id }, apply);
      });

  return AlertQueries.of({
    list,
    notifications,
    acknowledge: changing("acknowledge"),
    resolve: changing("resolve"),
  });
});

export const layer = Layer.effect(AlertQueries, make);
