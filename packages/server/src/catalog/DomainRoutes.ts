/**
 * Where an `http` domain's requests go besides its own port: a redirect, or path prefixes routed
 * to other HTTP ports of the domain's organisation.
 */
import { Access, type Events, type Gateway, Ids } from "@alloco/contract";
import { DomainRouting } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import type * as Policy from "#access/Policy.ts";
import { Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

export interface Routing {
  readonly redirect: Gateway.DomainRedirect | null;
  readonly routes: ReadonlyArray<Gateway.DomainRoute>;
}

export const PROXIED: Routing = { redirect: null, routes: [] };

/** A route can belong to a unit the viewer cannot read. Only return the local targets. */
export const routedPortIds = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT p.id FROM unit_port p
      WHERE p.unit_id = ${unit} AND EXISTS (SELECT 1 FROM domain_route r WHERE r.port_id = p.id)
      ORDER BY p.id
    `.pipe(Rows.all(Schema.Struct({ id: Ids.PortId })), Effect.map(Arr.map((row) => row.id))),
  );

/** The routing columns `rowsWhere` selects beside a claim. */
export const RoutingColumns = {
  redirect_to: Schema.NullOr(Schema.String),
  redirect_status: Schema.NullOr(Schema.Literals([301, 302, 307, 308])),
  redirect_preserve_path: Schema.NullOr(Schema.Literals([0, 1])),
  routes: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        path: Schema.String,
        portId: Ids.PortId,
        unitId: Ids.UnitId,
        stripPrefix: Schema.Literals([0, 1]),
      }),
    ),
  ),
};

type RoutingRow = {
  readonly [K in keyof typeof RoutingColumns]: (typeof RoutingColumns)[K]["Type"];
};

/** The SQL selecting `RoutingColumns` for claim `d`, routes in the order the gateway tries them. */
export const routingSql = (sql: SqlClient.SqlClient) => sql`
  d.redirect_to, d.redirect_status, d.redirect_preserve_path,
  (SELECT json_group_array(json_object('path', r.path, 'portId', r.port_id, 'unitId', r.unit_id,
      'stripPrefix', r.strip_prefix))
    FROM (SELECT r.path, r.port_id, rp.unit_id, r.strip_prefix
      FROM domain_route r JOIN unit_port rp ON rp.id = r.port_id
      WHERE r.claim_id = d.id ORDER BY length(r.path) DESC, lower(r.path)) r) AS routes`;

export const routingOf = (row: RoutingRow): Routing => ({
  redirect:
    row.redirect_to === null || row.redirect_status === null
      ? null
      : {
          to: row.redirect_to,
          status: row.redirect_status,
          preservePath: row.redirect_preserve_path === 1,
        },
  routes: Arr.map(row.routes, (route) => ({ ...route, stripPrefix: route.stripPrefix === 1 })),
});

export interface Requested {
  readonly redirect?: Gateway.DomainRedirect | null | undefined;
  readonly routes?: ReadonlyArray<Gateway.DomainPathRoute> | undefined;
}

/** Whether `input` asks anything of routing beyond proxying to the domain's own port. */
export const asksRouting = (input: Requested) =>
  (input.redirect !== undefined && input.redirect !== null) ||
  (input.routes !== undefined && input.routes.length > 0);

const refused = (hostname: string, problem: DomainRouting.Problem) =>
  Invalid.make({
    code: "invalid_domain",
    detail: `${hostname}: ${problem.detail}`,
    pointer: problem.pointer,
  });

const PortRow = Schema.Struct({
  id: Ids.PortId,
  unit_id: Ids.UnitId,
  http: Schema.Literals([0, 1]),
  protocol: Schema.Literals(["tcp", "udp"]),
  organisation_id: Ids.OrgId,
});

const selectPorts = (ports: ReadonlyArray<Ids.PortId>) =>
  ports.length === 0
    ? Effect.succeed([])
    : SqlClient.SqlClient.use(
        (sql) => sql`
          SELECT p.id, p.unit_id, p.http, p.protocol, j.organisation_id
          FROM unit_port p
          JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL
          JOIN project j ON j.id = u.project_id
          WHERE ${sql.in("p.id", ports)}
        `,
      ).pipe(Rows.all(PortRow));

/**
 * The policy checks routing to `routes` takes beyond the domain's own unit: changing the network of
 * every unit a route sends requests to. Ports that do not exist add none; `check` refuses them.
 */
export const checksFor = (routes: ReadonlyArray<Gateway.DomainPathRoute> | undefined) =>
  Effect.map(
    selectPorts(Arr.dedupe(Arr.map(routes ?? [], (route) => route.portId))),
    (ports): ReadonlyArray<Policy.Check> =>
      Arr.map(Arr.dedupe(Arr.map(ports, (port) => port.unit_id)), (unit) => ({
        action: "network.write",
        targets: { scope: Access.unitScope(unit) },
      })),
  );

/**
 * `current` with what `input` changes, or why not: a valid redirect, or path routes each to a live
 * HTTP port of `org`, never both.
 */
export const check = Effect.fn("DomainRoutes.check")(function* (
  org: Ids.OrgId,
  hostname: string,
  current: Routing,
  input: Requested,
) {
  const asked = input.redirect;
  if (asked !== undefined && asked !== null) {
    const problem = DomainRouting.redirectProblem(hostname, asked);
    if (problem !== undefined) return yield* refused(hostname, problem);
  }
  // A kept redirect is not checked again: one stored under older rules must not block other edits.
  const redirect =
    asked === undefined
      ? current.redirect
      : asked === null
        ? null
        : { ...asked, to: DomainRouting.canonicalRedirect(asked.to) };
  if (input.routes === undefined) {
    if (redirect !== null && current.routes.length > 0) {
      return yield* refused(hostname, {
        pointer: "/redirect",
        detail: "A redirect answers every path: clear `routes` with `[]` to redirect instead.",
      });
    }
    return { redirect, routes: current.routes };
  }
  const requested = input.routes;
  const problem = DomainRouting.routesProblem(requested);
  if (problem !== undefined) return yield* refused(hostname, problem);
  if (redirect !== null && requested.length > 0) {
    return yield* refused(hostname, {
      pointer: "/routes",
      detail: "A redirect answers every path: set `redirect` to `null` to route paths instead.",
    });
  }
  const ports = yield* selectPorts(Arr.map(requested, (route) => route.portId));
  const routes: Array<Gateway.DomainRoute> = [];
  for (const [index, route] of requested.entries()) {
    const at = (detail: string) =>
      refused(hostname, { pointer: `/routes/${index}/portId`, detail });
    const port = Arr.findFirst(ports, (candidate) => candidate.id === route.portId);
    if (port._tag === "None") return yield* at(`${route.portId} is no port of a live unit.`);
    if (port.value.http !== 1 || port.value.protocol !== "tcp") {
      return yield* at("Paths route to a TCP port marked as HTTP.");
    }
    if (port.value.organisation_id !== org) {
      return yield* at("Paths route only to units of the domain's own organisation.");
    }
    routes.push({ ...route, unitId: port.value.unit_id });
  }
  return { redirect, routes: DomainRouting.byPrecedence(routes) };
});

const sameRedirect = (one: Gateway.DomainRedirect | null, other: Gateway.DomainRedirect | null) =>
  one === null || other === null
    ? one === other
    : one.to === other.to && one.status === other.status && one.preservePath === other.preservePath;

const sameRoutes = (
  one: ReadonlyArray<Gateway.DomainPathRoute>,
  other: ReadonlyArray<Gateway.DomainPathRoute>,
) =>
  one.length === other.length &&
  Arr.every(one, (route, index) => {
    const twin = other[index];
    return (
      twin !== undefined &&
      twin.path === route.path &&
      twin.portId === route.portId &&
      twin.stripPrefix === route.stripPrefix
    );
  });

export const moved = (current: Routing, next: Routing) =>
  !sameRedirect(current.redirect, next.redirect) || !sameRoutes(current.routes, next.routes);

/**
 * Stores `next` for claim `id`, routes replaced whole. Routes go before a redirect is set and come
 * after it is cleared: the store keeps a redirecting domain free of them.
 */
export const write = Effect.fn("DomainRoutes.write")(function* (
  id: Ids.DomainClaimId,
  current: Routing,
  next: Routing,
) {
  const sql = yield* SqlClient.SqlClient;
  const routesMoved = !sameRoutes(current.routes, next.routes);
  if (routesMoved) yield* sql`DELETE FROM domain_route WHERE claim_id = ${id}`;
  if (!sameRedirect(current.redirect, next.redirect)) {
    const { redirect } = next;
    yield* sql`
      UPDATE domain_claim
      SET redirect_to = ${redirect?.to ?? null}, redirect_status = ${redirect?.status ?? null},
        redirect_preserve_path = ${redirect === null ? null : redirect.preservePath ? 1 : 0}
      WHERE id = ${id}
    `;
  }
  if (routesMoved) {
    for (const route of next.routes) {
      yield* sql`
        INSERT INTO domain_route (claim_id, path, port_id, strip_prefix)
        VALUES (${id}, ${route.path}, ${route.portId}, ${route.stripPrefix ? 1 : 0})
      `;
    }
  }
});

/** What history keeps of routing: flat, as its detail holds no nesting. */
export const detailOf = (routing: Routing) => ({
  redirect: routing.redirect === null ? null : routing.redirect.to,
  redirectStatus: routing.redirect === null ? null : routing.redirect.status,
  routes: Arr.join(
    Arr.map(
      routing.routes,
      (route) => `${route.path} → ${route.portId}${route.stripPrefix ? " (stripped)" : ""}`,
    ),
    ", ",
  ),
});

const ReferrerRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  hostname: Schema.String,
  acme_state: Schema.Literals(["waiting_for_dns", "active"]),
  route_revision: Schema.Int,
});

/**
 * Bumps the route revision of every domain that stays while its path routes to `target` (a port,
 * or every port of a unit) go with it, and tells its viewers. Runs before `target` goes.
 */
export const rerouteReferrers = Effect.fn("DomainRoutes.rerouteReferrers")(function* (
  target: { readonly unit: Ids.UnitId } | { readonly port: Ids.PortId },
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const ports =
    "unit" in target
      ? sql`SELECT id FROM unit_port WHERE unit_id = ${target.unit}`
      : sql`SELECT ${target.port}`;
  const rows = yield* sql`
    UPDATE domain_claim SET route_revision = route_revision + 1, updated_at = ${now}
    WHERE id IN (SELECT claim_id FROM domain_route WHERE port_id IN (${ports}))
      AND port_id NOT IN (${ports})
    RETURNING id, hostname, acme_state, route_revision,
      (SELECT unit_id FROM unit_port WHERE id = domain_claim.port_id) AS unit_id
  `.pipe(Rows.all(ReferrerRow));
  return Arr.map(
    Arr.sort(
      rows,
      Order.mapInput(Order.String, (row: typeof ReferrerRow.Type) => row.id),
    ),
    (row): Events.EventDraft => ({
      type: "domain.changed",
      at: DateTime.makeUnsafe(now),
      scope: Access.unitScope(row.unit_id),
      resourceId: row.id,
      revision: row.route_revision,
      data: { hostname: row.hostname, state: row.acme_state },
    }),
  );
});
