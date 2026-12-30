import { Access, Catalog, type Events, Ids } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { Unauthenticated } from "#access/AccessErrors.ts";
import { Authorizer, type Viewer } from "#access/Authorizer.ts";
import { NodePorts } from "#access/Organisations.ts";
import * as PermissionRules from "#access/PermissionRules.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { endAccess } from "#access/Shares.ts";
import * as Writes from "#access/Writes.ts";
import * as DomainRoutes from "#domains/DomainRoutes.ts";
import { RouteSignal } from "#domains/RouteSignal.ts";
import * as Locks from "#ops/Locks.ts";
import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as HostPorts from "./HostPorts.ts";
import { fencedAddresses, fetchProject, waitingOnGateway } from "./Projects.ts";
import * as Deps from "./StartDependencyGraph.ts";
import {
  edges,
  fetchUnit,
  type Located,
  networksIn,
  selectPorts,
  selectUnits,
  withoutConfig,
} from "./UnitRows.ts";

export interface UnitRecord {
  readonly name: string;
  readonly kind: Catalog.UnitKind;
  readonly recipeId?: Ids.RecipeId | null | undefined;
  readonly limits?: Catalog.UnitLimits | undefined;
  readonly startsAfter?: ReadonlyArray<Ids.UnitId> | undefined;
  readonly wantedState?: Catalog.WantedState | undefined;
}

const encodeLimits = Schema.encodeEffect(Schema.fromJsonString(Catalog.UnitLimits));
const limitsJson = (limits: Catalog.UnitLimits) =>
  Effect.catchTags(encodeLimits(limits), {
    SchemaError: ({ message }) => Invalid.make({ code: "invalid_limits", detail: message }),
  });

const nameTaken = (name: string) =>
  Writes.orTaken(
    `A server named ${name} already exists in this project. Choose another name.`,
    "name_taken",
  );

const AddressRow = Schema.Struct({ address: Schema.String });

/** The lowest address of `project` no server has and no route leads to; `.1` is the bridge's. */
const freeAddress = Effect.fn("Units.freeAddress")(function* (project: Catalog.Project) {
  const sql = yield* ReadSql;
  const network = project.subnet.replace(/\.0\/24$/u, "");
  const used = yield* sql`
    SELECT bridge_ip AS address FROM unit WHERE project_id = ${project.id} AND deleted_at IS NULL
  `.pipe(Rows.all(AddressRow));
  const fenced = yield* fencedAddresses(network);
  const taken = new Set([...used.map(({ address }) => address), ...fenced]);
  const free = Arr.range(2, 254)
    .map((host) => `${network}.${host}`)
    .find((address) => !taken.has(address));
  if (free !== undefined) return free;
  return yield* Conflict.make({
    code: "subnet_exhausted",
    detail: `No address is free in this project.${waitingOnGateway(fenced.length)}`,
  });
});

export type Sees = (
  unit: Ids.UnitId,
) => Effect.Effect<boolean, Unauthenticated | SqlError.SqlError, ReadSql>;

/** Whether `principal` holds something at, above or inside `scope`: whether it sees that place. */
export const callerReaches = (principal: Principal) =>
  Effect.fn("Units.callerReaches")(function* (scope: Access.Scope) {
    const now = yield* Clock.currentTimeMillis;
    const loaded = yield* PrincipalLoader.loadSubject(principal, now);
    const place = (yield* PrincipalLoader.resolvePlaces([scope])).get(scope);
    return place !== undefined && PermissionRules.reach(loaded.subject, place) !== "none";
  });

export const callerSees = (principal: Principal): Sees => {
  const reaches = callerReaches(principal);
  return (unit) => reaches(Access.unitScope(unit));
};

export const seesNone: Sees = () => Effect.succeed(false);

const badDependency = (detail: string) => Invalid.make({ code: "invalid_dependency", detail });

const TargetRow = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  isOwn: Schema.BooleanFromBit,
  isShared: Schema.BooleanFromBit,
  isDeleting: Schema.BooleanFromBit,
});

/**
 * A loop's servers as the caller is told them: the one it edits and those it sees by ID, and each
 * run of the rest counted, as a loop may pass through another organisation's servers.
 */
const seenSteps = Effect.fn("Units.seenSteps")(function* (
  cycle: ReadonlyArray<string>,
  edited: Ids.UnitId,
  sees: Sees,
) {
  const steps: Array<string> = [];
  let hidden = 0;
  for (const unit of cycle) {
    if (unit !== edited && !(yield* sees(Ids.UnitId.make(unit)))) {
      hidden += 1;
      continue;
    }
    if (hidden > 0) steps.push(`${hidden} other server${hidden === 1 ? "" : "s"}`);
    hidden = 0;
    steps.push(unit);
  }
  return steps.join(" → ");
});

/**
 * Makes `unit` start after `startsAfter`: servers of its organisation the caller sees, or shared
 * with it. One it already starts after stays allowed, as keeping it reaches nothing new.
 */
const writeDependencies = Effect.fn("Units.writeDependencies")(function* (
  { org, unit }: { readonly unit: Ids.UnitId; readonly org: Ids.OrgId },
  startsAfter: ReadonlyArray<Ids.UnitId>,
  kept: ReadonlyArray<Ids.UnitId>,
  sees: Sees,
) {
  const sql = yield* WriteSql;
  const wanted = Arr.dedupe(startsAfter);
  const found = yield* sql`
    SELECT u.id, u.name, p.organisation_id = ${org} AS isOwn,
      EXISTS (SELECT 1 FROM share s WHERE s.revoked_at IS NULL
        AND s.receiving_organisation_id = ${org} AND s.scope = 'unit:' || u.id) AS isShared,
      EXISTS (SELECT 1 FROM operation_lock l JOIN operation o ON o.id = l.operation_id
        WHERE l.resource_key = 'unit:' || u.id AND o.kind = 'unit.delete') AS isDeleting
    FROM unit u JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
    WHERE u.deleted_at IS NULL AND ${sql.in("u.id", wanted)}
  `.pipe(Rows.all(TargetRow));
  for (const id of wanted) {
    const target = found.find((row) => row.id === id);
    const isReached =
      target !== undefined &&
      (target.isShared || (target.isOwn && (kept.includes(id) || (yield* sees(id)))));
    if (!isReached) {
      // A missing server and an unseen one read the same, so nobody can probe for IDs.
      return yield* badDependency(
        `${id}: A unit starts after units of its own organisation that you can see, or units shared with it.`,
      );
    }
    if (target.isDeleting) {
      return yield* badDependency(
        `${target.name} is being deleted. Pick another server to start after.`,
      );
    }
  }
  const current = yield* edges;
  const cycle = Deps.wouldCreateCycle(current, unit, wanted);
  if (cycle !== undefined) {
    const steps = yield* seenSteps(cycle, unit, sees);
    return yield* Invalid.make({
      code: "dependency_cycle",
      detail: `The start order would loop: ${steps}.`,
    });
  }
  yield* sql`DELETE FROM unit_dependency WHERE unit_id = ${unit}`;
  for (const after of wanted) {
    yield* sql`
      INSERT INTO unit_dependency (unit_id, starts_after_unit_id) VALUES (${unit}, ${after})`;
  }
});

export const insertUnit = Effect.fn("Units.insertUnit")(function* (
  principal: Principal,
  id: Ids.UnitId,
  project: Catalog.Project,
  { kind, limits = Catalog.DEFAULT_LIMITS, name, recipeId = null, ...input }: UnitRecord,
) {
  const sql = yield* WriteSql;
  if (recipeId !== null) {
    yield* sql`SELECT id FROM recipe WHERE id = ${recipeId} AND deleted_at IS NULL`.pipe(
      Rows.orNotFound(recipeId),
    );
  }
  const now = yield* Clock.currentTimeMillis;
  const address = yield* freeAddress(project);
  const encoded = yield* limitsJson(limits);
  yield* sql`
    INSERT INTO unit
      (id, project_id, name, kind, recipe_id, bridge_ip, limits_json, wanted_state, created_at,
        updated_at)
    VALUES (${id}, ${project.id}, ${name}, ${kind}, ${recipeId}, ${address}, ${encoded},
      ${input.wantedState ?? "stopped"}, ${now}, ${now})
  `.pipe(nameTaken(name));
  const owner = { unit: id, org: project.organisationId };
  yield* writeDependencies(owner, input.startsAfter ?? [], [], callerSees(principal));
  return id;
});

const DependantRow = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  projectId: Ids.ProjectId,
});

/** Refuses to delete a server others start after, naming those of its project the caller sees. */
export const refuseDependants = Effect.fn("Units.refuseDependants")(function* (
  { unit }: Located,
  sees: Sees,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT u.id, u.name, u.project_id AS projectId FROM unit_dependency d
    JOIN unit u ON u.id = d.unit_id AND u.deleted_at IS NULL
    WHERE d.starts_after_unit_id = ${unit.id} ORDER BY u.name
  `.pipe(Rows.all(DependantRow));
  if (rows.length === 0) return;
  const seen = yield* Effect.filter(
    rows.filter(({ projectId }) => projectId === unit.projectId),
    ({ id }) => sees(id),
  );
  const rest = rows.length - seen.length;
  const others = `${rest} ${seen.length === 0 ? "" : "other "}server${rest === 1 ? "" : "s"}`;
  const who = [...seen.map(({ name }) => name), ...(rest === 0 ? [] : [others])];
  return yield* badDependency(
    `${who.join(", ")} ${rows.length === 1 ? "starts" : "start"} after ${unit.name}. Change their start order first.`,
  );
});

const ReleasedRow = Schema.Struct({ id: Ids.DomainClaimId, isHttp: Schema.BooleanFromBit });

/** Tells of the domains that went with their port or unit, and wakes the gateway for its own. */
const domainsReleased = (
  unit: Ids.UnitId,
  released: ReadonlyArray<typeof ReleasedRow.Type>,
  rerouted: ReadonlyArray<Events.EventDraft>,
  now: number,
) => ({
  events: [
    ...released.map(({ id }) =>
      resourceDeleted({ scope: Access.unitScope(unit), resourceId: id, now }),
    ),
    ...rerouted,
  ],
  routed: released.filter(({ isHttp }) => isHttp).length + rerouted.length,
});

/** Deletes a unit; a trigger takes its configuration along. `routed` counts the routes dropped. */
export const retireUnit = Effect.fn("Units.retireUnit")(function* (
  { organisationId, unit: { id, projectId } }: Located,
  actor: Access.Actor,
  now: number,
) {
  const sql = yield* WriteSql;
  const scope = Access.unitScope(id);
  const domains = yield* sql`
    SELECT d.id, d.kind = 'http' AS isHttp FROM domain_claim d
    JOIN unit_port p ON p.id = d.port_id WHERE p.unit_id = ${id}
  `.pipe(Rows.all(ReleasedRow));
  // Path routes of other domains to this unit's ports go with them.
  const rerouted = yield* DomainRoutes.rerouteReferrers({ unit: id }, now);
  const { events, routed } = domainsReleased(id, domains, rerouted, now);
  yield* sql`DELETE FROM pin WHERE unit_id = ${id}`;
  const [rights, alerts] = yield* EndedAlerts.during(
    Effect.andThen(
      sql`UPDATE unit SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${id}`,
      endAccess({ scope, id }, { actor, org: organisationId }),
    ),
  );
  const deleted = resourceDeleted({ scope: Access.projectScope(projectId), resourceId: id, now });
  return { events: [...rights, ...alerts, ...events, deleted], routed };
});

export interface RecordUpdate {
  readonly name?: string | undefined;
  readonly revision: number;
  readonly limits?: Catalog.UnitLimits | undefined;
  readonly startsAfter?: ReadonlyArray<Ids.UnitId> | undefined;
  readonly rollback?: Catalog.UnitRollback | null | undefined;
}

export const sameUnits = (a: ReadonlyArray<Ids.UnitId>, b: ReadonlyArray<Ids.UnitId>) =>
  Equal.equals(new Set(a), new Set(b));

/** The answer to an edit made against a revision that is no longer the server's own. */
export const staleUnit = (requested: number) => Writes.stale("The server", requested);

/** Writes what `input` changes, if anything or if `touched`; returns whether it wrote. */
export const updateRecord = Effect.fn("Units.updateRecord")(function* (
  sees: Sees,
  { organisationId, unit }: Located,
  { revision, ...input }: RecordUpdate,
  touched: boolean,
) {
  const sql = yield* WriteSql;
  if (revision !== unit.revision) return yield* staleUnit(revision);
  const { limits = unit.limits, name = unit.name, startsAfter = unit.startsAfter } = input;
  const { rollback = unit.config.rollback } = input;
  const isReordered = !sameUnits(startsAfter, unit.startsAfter);
  const isSame =
    name === unit.name &&
    Equal.equals(limits, unit.limits) &&
    Equal.equals(rollback, unit.config.rollback) &&
    !isReordered;
  if (isSame && !touched) return false;
  if (input.startsAfter !== undefined) {
    const owner = { unit: unit.id, org: organisationId };
    yield* writeDependencies(owner, startsAfter, unit.startsAfter, sees);
  }
  const now = yield* Clock.currentTimeMillis;
  const encoded = yield* limitsJson(limits);
  yield* sql`
    UPDATE unit SET name = ${name}, limits_json = ${encoded},
      rollback_watch_seconds = ${rollback?.watchSeconds ?? null},
      rollback_backups = ${rollback?.backups === false ? 0 : 1}, revision = revision + 1,
      updated_at = ${now}
    WHERE id = ${unit.id}
  `.pipe(nameTaken(name));
  return true;
});

export interface PortContext {
  readonly nodePorts: ReadonlyArray<number>;
  /**
   * Ports processes outside alloco hold, given unless the server is stopped: a stopped server may
   * stage a port something else still holds, and its start checks it again.
   */
  readonly inUse?: HostPorts.InUse | undefined;
}

const FreedomRow = Schema.Struct({
  isAllowed: Schema.BooleanFromBit,
  isClaimed: Schema.BooleanFromBit,
});

/** Publishes `port` on `hostPort`, one of its organisation's that nothing else holds. */
const claimHostPort = Effect.fn("Units.claimHostPort")(function* (
  org: Ids.OrgId,
  port: { readonly id: Ids.PortId; readonly protocol: Catalog.Protocol },
  hostPort: number,
  { inUse, nodePorts }: PortContext,
) {
  const sql = yield* WriteSql;
  const { protocol } = port;
  const unavailable = (why: string) =>
    Conflict.make({ code: "port_unavailable", detail: `Port ${hostPort}/${protocol} ${why}` });
  if (nodePorts.includes(hostPort)) {
    return yield* unavailable("is reserved for the node. Choose another port.");
  }
  const { isAllowed, isClaimed } = yield* sql`
    SELECT EXISTS (SELECT 1 FROM port_range WHERE organisation_id = ${org}
        AND released_at IS NULL AND ${hostPort} BETWEEN from_port AND to_port) AS isAllowed,
      EXISTS (SELECT 1 FROM port_claim
        WHERE host_port = ${hostPort} AND protocol = ${protocol}) AS isClaimed
  `.pipe(Rows.one(FreedomRow));
  if (!isAllowed) {
    return yield* unavailable(
      "is outside the organisation's port ranges. Choose a port in an allowed range.",
    );
  }
  if (isClaimed) {
    return yield* unavailable("is published by another server. Choose another port.");
  }
  if (inUse !== undefined && HostPorts.holds(inUse, protocol, hostPort)) {
    return yield* unavailable("is in use by a process outside alloco. Choose another port.");
  }
  yield* sql`
    INSERT INTO port_claim (host_port, protocol, port_id, created_at)
    VALUES (${hostPort}, ${protocol}, ${port.id}, ${yield* Clock.currentTimeMillis})`;
});

export const insertPort = Effect.fn("Units.insertPort")(function* (
  { organisationId, unit }: Located,
  { containerPort, hostPort = null, http = false, protocol }: Catalog.PortCreate,
  context: PortContext,
) {
  const sql = yield* WriteSql;
  const id = yield* Ids.make("prt");
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO unit_port (id, unit_id, container_port, protocol, http, created_at)
    VALUES (${id}, ${unit.id}, ${containerPort}, ${protocol}, ${http ? 1 : 0}, ${now})
  `.pipe(
    Writes.orTaken(
      `Port ${containerPort}/${protocol} already exists on this server.`,
      "port_exists",
    ),
  );
  if (hostPort !== null) {
    yield* claimHostPort(organisationId, { id, protocol }, hostPort, context);
  }
  return id;
});

const portOf = (unit: Ids.UnitId, port: Ids.PortId) =>
  Effect.flatMap(selectPorts([unit]), (ports) => {
    const found = ports.find(({ id }) => id === port);
    return found === undefined ? NotFound.make({ resource: port }) : Effect.succeed(found);
  });

/** Whether the engine holds none of the server's ports. A crash restart reuses its container. */
const isQuiet = ({ unconfirmed, unit: { observedState } }: Located) =>
  !unconfirmed && [null, "new", "stopped", "halted"].includes(observedState);

const refuseLive = (located: Located, port: Catalog.UnitPort) =>
  port.hostPort === null || isQuiet(located)
    ? Effect.void
    : Conflict.make({
        code: "port_live",
        detail: "Stop the server before changing or unpublishing a live public port.",
      });

/** `unit` as the caller may read it. */
const readableBy = (viewer: Viewer, unit: Catalog.Unit) =>
  Effect.map(viewer.allows("config.read", { scope: Access.unitScope(unit.id) }), (allowed) =>
    allowed ? unit : withoutConfig(unit),
  );

export const Units = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;
  const nodePorts = yield* NodePorts;
  const hostPorts = yield* HostPorts.HostPorts;

  /** The servers of `project` whose status the caller may read. */
  const list = (principal: Principal, project: Ids.ProjectId) =>
    authorizer.read(
      principal,
      Effect.fn("Units.list")(function* (viewer) {
        const sql = yield* ReadSql;
        yield* viewer.reached(Access.projectScope(project));
        yield* fetchProject(project);
        const units = yield* selectUnits(sql.and([sql`u.project_id = ${project}`]));
        const ids = Arr.map(units, ({ unit }) => unit.id);
        const readable = yield* viewer.allowedUnits("power.read", ids);
        const configured = yield* viewer.allowedUnits("config.read", ids);
        return units.flatMap(({ unit }) => {
          if (!readable.has(unit.id)) return [];
          return [configured.has(unit.id) ? unit : withoutConfig(unit)];
        });
      }),
    );

  const get = (principal: Principal, unit: Ids.UnitId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("power.read", { unit }),
        Effect.flatMap(fetchUnit(unit), (located) => readableBy(viewer, located.unit)),
      ),
    );

  const create = (principal: Principal, project: Ids.ProjectId, input: UnitRecord) =>
    authorizer.run(
      principal,
      "unit.create",
      { project },
      Effect.fn("Units.create")(function* () {
        const owner = yield* fetchProject(project);
        const minted = yield* Ids.make("unt");
        const id = yield* insertUnit(principal, minted, owner, input);
        const { unit } = yield* fetchUnit(id);
        const scope = Access.projectScope(project);
        return {
          result: unit,
          events: [yield* Writes.changed("unit", scope, id, unit.revision)],
        };
      }),
    );

  const ports = (principal: Principal, unit: Ids.UnitId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("network.read", { scope: Access.unitScope(unit) }),
        Effect.andThen(fetchUnit(unit), selectPorts([unit])),
      ),
    );

  const projectPorts = (principal: Principal, project: Ids.ProjectId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.reached(Access.projectScope(project)),
        Effect.flatMap(networksIn(viewer, [project]), selectPorts),
      ),
    );

  /** The ports of each of `projects` the caller reaches. */
  const portsOf = (principal: Principal, projects: ReadonlyArray<Ids.ProjectId>) =>
    authorizer.read(
      principal,
      Effect.fn("Units.portsOf")(function* (viewer) {
        const sql = yield* ReadSql;
        const reached = yield* viewer.reachable(projects.map(Access.projectScope));
        const seen = Arr.dedupe(projects).filter((id) => reached.has(Access.projectScope(id)));
        const found = yield* Effect.flatMap(networksIn(viewer, seen), selectPorts);
        const places = yield* sql`
          SELECT id, project_id AS projectId FROM unit WHERE ${sql.in("project_id", seen)}
        `.pipe(Rows.all(Schema.Struct({ id: Ids.UnitId, projectId: Ids.ProjectId })));
        const projectAt = new Map(places.map(({ id, projectId }) => [id, projectId]));
        const portsAt = Arr.groupBy(found, ({ unitId }) => projectAt.get(unitId) ?? "");
        return seen.map((projectId) => ({ projectId, ports: portsAt[projectId] ?? [] }));
      }),
    );

  /** The server whose ports change, unless an operation holds it. */
  const unlocked = (unit: Ids.UnitId) =>
    Effect.tap(fetchUnit(unit), Locks.assertUnlocked([Locks.unitLock(unit)]));

  /** A running server's next restart must find the port free, so only a quiet one stages. */
  const contextOf = (located: Located, inUse: HostPorts.InUse): PortContext => ({
    nodePorts,
    inUse: isQuiet(located) ? undefined : inUse,
  });

  const addPort = (principal: Principal, unit: Ids.UnitId, input: Catalog.PortCreate) =>
    Effect.flatMap(hostPorts.inUse, (inUse) =>
      authorizer.run(
        principal,
        "network.write",
        { scope: Access.unitScope(unit) },
        Effect.fn("Units.addPort")(function* () {
          const located = yield* unlocked(unit);
          const id = yield* insertPort(located, input, contextOf(located, inUse));
          const changed = yield* Writes.changed("port", Access.unitScope(unit), id);
          return { result: yield* portOf(unit, id), events: [changed] };
        }),
      ),
    );

  /** Publishes, moves or unpublishes a port, which keeps its ID and so its domains. */
  const updatePort = (
    principal: Principal,
    unit: Ids.UnitId,
    port: Ids.PortId,
    { hostPort }: Catalog.PortUpdate,
  ) =>
    Effect.flatMap(hostPorts.inUse, (inUse) =>
      authorizer.run(
        principal,
        "network.write",
        { scope: Access.unitScope(unit) },
        Effect.fn("Units.updatePort")(function* () {
          const sql = yield* WriteSql;
          const located = yield* unlocked(unit);
          const found = yield* portOf(unit, port);
          if (found.hostPort === hostPort) return { result: found, events: [] };
          yield* refuseLive(located, found);
          const now = yield* Clock.currentTimeMillis;
          const scope = Access.unitScope(unit);
          yield* sql`DELETE FROM port_claim WHERE port_id = ${port}`;
          const changed = yield* Writes.changed("port", scope, port);
          if (hostPort !== null) {
            const context = contextOf(located, inUse);
            yield* claimHostPort(located.organisationId, found, hostPort, context);
            return { result: yield* portOf(unit, port), events: [changed] };
          }
          // A direct domain names a published port: unpublishing it releases the domain.
          const released = yield* sql`
            DELETE FROM domain_claim WHERE port_id = ${port} AND kind = 'direct'
            RETURNING id, 0 AS isHttp
          `.pipe(Rows.all(ReleasedRow));
          const { events } = domainsReleased(unit, released, [], now);
          // The primary domain may have been among them.
          const retold = released.length === 0 ? [] : [yield* Writes.changed("unit", scope, unit)];
          return {
            result: yield* portOf(unit, port),
            events: [changed, ...events, ...retold],
          };
        }),
      ),
    );

  const removePort = (principal: Principal, unit: Ids.UnitId, port: Ids.PortId) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      Effect.fn("Units.removePort")(function* () {
        const sql = yield* WriteSql;
        const located = yield* unlocked(unit);
        const removed = yield* portOf(unit, port);
        yield* refuseLive(located, removed);
        const now = yield* Clock.currentTimeMillis;
        const scope = Access.unitScope(unit);
        yield* sql`DELETE FROM port_claim WHERE port_id = ${port}`;
        const rerouted = yield* DomainRoutes.rerouteReferrers({ port }, now);
        const released = yield* sql`
          DELETE FROM domain_claim WHERE port_id = ${port} RETURNING id, kind = 'http' AS isHttp
        `.pipe(Rows.all(ReleasedRow));
        yield* sql`DELETE FROM unit_port WHERE id = ${port}`;
        const { events, routed } = domainsReleased(unit, released, rerouted, now);
        const retold = released.length === 0 ? [] : [yield* Writes.changed("unit", scope, unit)];
        return {
          result: undefined,
          events: [...events, ...retold, resourceDeleted({ scope, resourceId: port, now })],
          hotUpdates: routed > 0 ? [routeSignal.wake] : [],
        };
      }),
    );

  return { list, get, create, ports, projectPorts, portsOf, addPort, updatePort, removePort };
});
