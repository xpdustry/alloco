/**
 * Where an `http` domain's requests go besides its own port: a redirect, or path prefixes routed
 * to other HTTP ports of the domain's organisation.
 */
import { Access, DomainRouting, type Events, type Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import type { Check } from "#access/Authorizer.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

export interface Routing {
  readonly redirect: Gateway.DomainRedirect | null;
  readonly routes: ReadonlyArray<Gateway.DomainRoute>;
}

export const PROXIED: Routing = { redirect: null, routes: [] };

/** A route can belong to a unit the viewer cannot read. Only return the local targets. */
export const routedPortIds = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT p.id FROM unit_port p
      WHERE p.unit_id = ${unit} AND EXISTS (SELECT 1 FROM domain_route r WHERE r.port_id = p.id)
      ORDER BY p.id
    `.pipe(Rows.all(Schema.Struct({ id: Ids.PortId })), Effect.map(Arr.map((row) => row.id))),
  );

/** The redirect of claim `d`, as JSON. */
export const redirectSql = (sql: Query) => sql`
  iif(d.redirect_to IS NULL, NULL, json_object('to', d.redirect_to, 'status', d.redirect_status,
    'preservePath', json(iif(d.redirect_preserve_path, 'true', 'false'))))`;

/** The path routes of claim `d`, as JSON, in the order the gateway tries them. */
export const routesSql = (sql: Query) => sql`
  (SELECT json_group_array(json_object('path', r.path, 'portId', r.port_id, 'unitId', rp.unit_id,
      'stripPrefix', json(iif(r.strip_prefix, 'true', 'false')))
      ORDER BY length(r.path) DESC, lower(r.path))
    FROM domain_route r JOIN unit_port rp ON rp.id = r.port_id
    WHERE r.claim_id = d.id)`;

export interface Requested {
  readonly redirect?: Gateway.DomainRedirect | null | undefined;
  readonly routes?: ReadonlyArray<Gateway.DomainPathRoute> | undefined;
}

/** Whether `input` asks anything of routing beyond proxying to the domain's own port. */
export const asksRouting = (input: Requested) =>
  (input.redirect !== undefined && input.redirect !== null) ||
  (input.routes !== undefined && input.routes.length > 0);

const TargetRow = Schema.Struct({
  id: Ids.PortId,
  unitId: Ids.UnitId,
  orgId: Ids.OrgId,
  http: Schema.BooleanFromBit,
});

const selectTargets = (routes: ReadonlyArray<Gateway.DomainPathRoute>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT p.id, p.unit_id AS unitId, j.organisation_id AS orgId,
        p.http = 1 AND p.protocol = 'tcp' AS http
      FROM unit_port p
      JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL
      JOIN project j ON j.id = u.project_id
      WHERE ${sql.in(
        "p.id",
        Arr.map(routes, (route) => route.portId),
      )}
    `.pipe(Rows.all(TargetRow)),
  );

/** Routing to a unit takes the right to change its network, too. `check` refuses unknown ports. */
export const checksFor = (routes: ReadonlyArray<Gateway.DomainPathRoute> = []) =>
  Effect.map(
    selectTargets(routes),
    Arr.map(({ unitId }): Check => ({
      action: "network.write",
      targets: { scope: Access.unitScope(unitId) },
    })),
  );

const targetProblem = (org: Ids.OrgId, target: typeof TargetRow.Type | undefined) => {
  if (target === undefined) return undefined;
  if (target.orgId !== org) return "Paths route only to units of the domain's own organisation.";
  return target.http ? undefined : "Paths route to a TCP port marked as HTTP.";
};

/** `current` with what `input` changes: a redirect, or path routes to HTTP ports of `org`. */
export const check = Effect.fn("DomainRoutes.check")(function* (
  org: Ids.OrgId,
  hostname: string,
  current: Routing,
  input: Requested,
) {
  const refuse = (pointer: string, detail: string) =>
    Invalid.make({ code: "invalid_domain", detail: `${hostname}: ${detail}`, pointer });
  const asked = input.redirect ?? null;
  const problem =
    (asked === null ? undefined : DomainRouting.redirectProblem(hostname, asked)) ??
    DomainRouting.routesProblem(input.routes ?? []);
  if (problem !== undefined) return yield* refuse(problem.pointer, problem.detail);
  // A redirect stored under older rules is left alone.
  const redirect =
    input.redirect === undefined
      ? current.redirect
      : asked === null
        ? null
        : { ...asked, to: DomainRouting.canonicalRedirect(asked.to) };
  if (redirect !== null && (input.routes ?? current.routes).length > 0) {
    return yield* input.routes === undefined
      ? refuse(
          "/redirect",
          "A redirect answers every path: clear `routes` with `[]` to redirect instead.",
        )
      : refuse(
          "/routes",
          "A redirect answers every path: set `redirect` to `null` to route paths instead.",
        );
  }
  if (input.routes === undefined) return { redirect, routes: current.routes };
  const targets = yield* selectTargets(input.routes);
  const routes: Array<Gateway.DomainRoute> = [];
  for (const [index, route] of input.routes.entries()) {
    const target = targets.find(({ id }) => id === route.portId);
    const wrong = targetProblem(org, target);
    if (target === undefined || wrong !== undefined) {
      const detail = wrong ?? `${route.portId} is no port of a live unit.`;
      return yield* refuse(`/routes/${index}/portId`, detail);
    }
    routes.push({ ...route, unitId: target.unitId });
  }
  return { redirect, routes: DomainRouting.byPrecedence(routes) };
});

export const moved = (current: Routing, next: Routing) =>
  !Equal.equals(current.redirect, next.redirect) || !Equal.equals(current.routes, next.routes);

/** The store refuses a redirect beside path routes, so routes go first and come back last. */
export const write = Effect.fn("DomainRoutes.write")(function* (
  id: Ids.DomainClaimId,
  { redirect, routes }: Routing,
) {
  const sql = yield* WriteSql;
  yield* sql`DELETE FROM domain_route WHERE claim_id = ${id}`;
  yield* sql`
    UPDATE domain_claim
    SET redirect_to = ${redirect?.to ?? null}, redirect_status = ${redirect?.status ?? null},
      redirect_preserve_path = ${redirect === null ? null : Number(redirect.preservePath)}
    WHERE id = ${id}
  `;
  for (const { path, portId, stripPrefix } of routes) {
    yield* sql`
      INSERT INTO domain_route (claim_id, path, port_id, strip_prefix)
      VALUES (${id}, ${path}, ${portId}, ${Number(stripPrefix)})
    `;
  }
});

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
  unitId: Ids.UnitId,
  hostname: Schema.String,
  acmeState: Schema.Literals(["waiting_for_dns", "active"]),
  routeRevision: Schema.Int,
});

/**
 * Bumps the route revision of every domain that stays while its path routes to `target` (a port,
 * or every port of a unit) go with it, and tells its viewers. Runs before `target` goes.
 */
export const rerouteReferrers = Effect.fn("DomainRoutes.rerouteReferrers")(function* (
  target: { readonly unit: Ids.UnitId } | { readonly port: Ids.PortId },
  now: number,
) {
  const sql = yield* WriteSql;
  const ports =
    "unit" in target
      ? sql`SELECT id FROM unit_port WHERE unit_id = ${target.unit}`
      : sql`SELECT ${target.port}`;
  const rows = yield* sql`
    UPDATE domain_claim SET route_revision = route_revision + 1, updated_at = ${now}
    WHERE id IN (SELECT claim_id FROM domain_route WHERE port_id IN (${ports}))
      AND port_id NOT IN (${ports})
    RETURNING id, hostname, acme_state AS acmeState, route_revision AS routeRevision,
      (SELECT unit_id FROM unit_port WHERE id = domain_claim.port_id) AS unitId
  `.pipe(Rows.all(ReferrerRow));
  return Arr.map(rows, (row): Events.EventDraft => ({
    type: "domain.changed",
    at: DateTime.makeUnsafe(now),
    scope: Access.unitScope(row.unitId),
    resourceId: row.id,
    revision: row.routeRevision,
    data: { hostname: row.hostname, state: row.acmeState },
  }));
});
