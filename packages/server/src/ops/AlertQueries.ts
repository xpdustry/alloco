/**
 * The alerts a caller may see, and the two things they do to one: acknowledge it and resolve it.
 * Whoever reads the operations of an alert's place reads it, and changing it takes `power.control`
 * there. An alert about the node follows the node's rule.
 *
 * Only someone who can save the master key sees its alert, and confirming the backup resolves it.
 * An alert on a person's own account is theirs alone, signed in as themselves.
 */
import { Access, Alerts as Wire, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { Forbidden } from "#access/AccessErrors.ts";
import { Authorizer, type Viewer, viewerOf } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import * as Alerts from "./Alerts.ts";
import { liveScopeOf, page, readableScopes, readsOperationsOn } from "./ScopedPages.ts";

interface AlertFilter {
  readonly scope?: Wire.AlertScope | undefined;
  readonly state?: Wire.AlertState | undefined;
  readonly before?: Ids.AlertId | undefined;
  readonly limit: number;
}

const isPlace = Schema.is(Runtime.Place);

/** The caller's own account. None for a token, or for someone seeing the node as another. */
const ownScopes = ({ actor, viewing }: Viewer): ReadonlyArray<Wire.AlertScope> =>
  actor.kind === "person" && viewing === null ? [`person:${actor.personId}`] : [];

export const readsKeyAlert = (viewer: Viewer) =>
  viewer.viewing === null
    ? Effect.map(
        viewer.decide({ action: "masterKey.manage", targets: {} }),
        ({ status }) => status === "allow",
      )
    : Effect.succeed(false);

const visibleAlerts = Effect.fn("AlertQueries.visibleAlerts")(function* (viewer: Viewer) {
  const sql = yield* ReadSql;
  const readsKey = yield* readsKeyAlert(viewer);
  return readsKey ? sql`1 = 1` : sql`i.kind <> 'master_key_not_backed_up'`;
});

const ReceiverRow = Schema.Struct({ org: Ids.OrgId });

/** Whether the viewer sees the unit's name elsewhere: on its own page, or among an organisation's shares. */
const seesUnit = (viewer: Viewer) =>
  Effect.fnUntraced(function* (unit: Ids.UnitId) {
    const scope = Access.unitScope(unit);
    if ((yield* viewer.reach(scope)) !== "none") return true;
    const sql = yield* ReadSql;
    const receivers = yield* sql`
      SELECT receiving_organisation_id AS org FROM share
      WHERE scope = ${scope} AND revoked_at IS NULL
    `.pipe(Rows.all(ReceiverRow));
    for (const { org } of receivers) {
      if (yield* viewer.allows("share.list", { org })) return true;
    }
    return false;
  });

const FiledRow = Schema.Struct({ kind: Wire.AlertKind, scope: Wire.AlertScope });

/** Where the right to change the alert is weighed. One the viewer may not read is not found. */
const weighedOn = Effect.fn("AlertQueries.weighedOn")(function* (
  viewer: Viewer,
  id: Ids.AlertId,
  action: "acknowledge" | "resolve",
) {
  const sql = yield* ReadSql;
  const missing = () => NotFound.make({ resource: id });
  const { kind, scope } = yield* sql`SELECT kind, scope FROM alert WHERE id = ${id}`.pipe(
    Rows.oneOr(FiledRow, missing),
  );
  const isKey = kind === "master_key_not_backed_up";
  if (ownScopes(viewer).includes(scope)) return scope;
  if (!isPlace(scope) || !(yield* readsOperationsOn(viewer, scope))) return yield* missing();
  if (isKey && !(yield* readsKeyAlert(viewer))) return yield* missing();
  if (isKey && action === "resolve") {
    return yield* Forbidden.make({
      action: "node.alerts.update",
      reason: "Confirm the master key backup to resolve this alert.",
      missing: [],
    });
  }
  return scope === "node" ? scope : yield* liveScopeOf(scope);
});

const LIMIT = 25;
const Notified = Schema.Struct({ id: Ids.AlertId, unseen: Schema.Int });
const Stuck = Schema.Struct({
  ...Wire.NotificationOperation.fields,
  createdAt: Schema.DateTimeUtcFromMillis,
  total: Schema.Int,
});

/** The open alerts and stuck operations of an organisation, the node and the caller. */
export const notifications = (principal: PrincipalLoader.Principal, orgId: Ids.OrgId | undefined) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        const sql = yield* ReadSql;
        const org =
          orgId === undefined ? [] : yield* readableScopes(viewer, Access.orgScope(orgId));
        const node = yield* readableScopes(viewer, "node");
        const scopes = [...org, ...node, ...ownScopes(viewer)];
        const visible = yield* visibleAlerts(viewer);
        const alerts = yield* sql`
        SELECT id, unseen FROM (
          SELECT id, sum(acknowledged_at IS NULL) OVER () AS unseen,
            row_number() OVER (
              PARTITION BY scope = 'node', scope GLOB 'person:*'
              ORDER BY kind = 'master_key_not_backed_up' DESC, acknowledged_at IS NULL DESC,
                severity = 'critical' DESC, raised_at DESC, id DESC
            ) AS position
          FROM alert i WHERE resolved_at IS NULL AND ${sql.in("scope", scopes)} AND ${visible}
        ) WHERE position <= ${LIMIT}
      `.pipe(Rows.all(Notified));
        const stuck = yield* sql`
        SELECT id, kind, scope, created_at AS createdAt, count(*) OVER () AS total
        FROM operation WHERE state = 'needs_attention' AND finished_at IS NULL
          AND ${sql.in("scope", org)}
        ORDER BY created_at DESC, id DESC LIMIT ${LIMIT}
      `.pipe(Rows.all(Stuck));
        const ids = Arr.map(alerts, ({ id }) => id);
        return {
          alerts: yield* Alerts.byIds(ids, seesUnit(viewer)),
          operations: Arr.map(stuck, (operation) => Struct.omit(operation, ["total"])),
          unseen: (alerts[0]?.unseen ?? 0) + (stuck[0]?.total ?? 0),
        };
      }),
    ),
  );

export const list = (principal: PrincipalLoader.Principal, filter: AlertFilter) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        const sql = yield* ReadSql;
        const { scope, state, before, limit } = filter;
        const scopes =
          scope === undefined || isPlace(scope) ? yield* readableScopes(viewer, scope) : [];
        const visible = yield* visibleAlerts(viewer);
        const resolved = state === "open" ? sql`IS NULL` : sql`IS NOT NULL`;
        const { ids, nextBefore } = yield* page({
          from: "alert",
          id: Ids.AlertId,
          scopes: [
            ...scopes,
            ...ownScopes(viewer).filter((own) => scope === undefined || scope === own),
          ],
          visible,
          where: state === undefined ? sql`1 = 1` : sql`i.resolved_at ${resolved}`,
          before,
          limit,
        });
        return { items: yield* Alerts.byIds(ids, seesUnit(viewer)), nextBefore };
      }),
    ),
  );

/**
 * Weighs the alert before the commit, to know which right it takes, and again in it, so that a
 * right taken away meanwhile changes nothing.
 */
const changing =
  (action: "acknowledge" | "resolve") => (principal: PrincipalLoader.Principal, id: Ids.AlertId) =>
    Effect.gen(function* () {
      const authorizer = yield* Authorizer;
      const { value: scope } = yield* authorizer.read(principal, (viewer) =>
        weighedOn(viewer, id, action),
      );
      const apply = Effect.fn("AlertQueries.apply")(function* (proof: {
        readonly actor: PrincipalLoader.Caller;
      }) {
        const now = yield* Clock.currentTimeMillis;
        const loaded = yield* PrincipalLoader.loadSubject(principal, now);
        const viewer = yield* viewerOf(loaded, now);
        yield* weighedOn(viewer, id, action);
        const events =
          action === "acknowledge"
            ? yield* Alerts.acknowledge(id, PrincipalLoader.actorKey(proof.actor), now)
            : yield* Alerts.resolveById(id, now);
        const [after] = yield* Alerts.byIds([id], seesUnit(viewer));
        if (after === undefined) return yield* NotFound.make({ resource: id });
        return { result: after, events };
      });
      if (scope === "node") {
        return yield* authorizer.run(principal, "node.alerts.update", { resource: id }, apply);
      }
      if (!isPlace(scope)) {
        return yield* authorizer.run(principal, "alert.updateOwn", { resource: id }, apply);
      }
      return yield* authorizer.run(principal, "alert.update", { scope, resource: id }, apply);
    });

export const acknowledge = changing("acknowledge");
export const resolve = changing("resolve");
