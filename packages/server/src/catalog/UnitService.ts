import { Access, Catalog, Ids } from "@alloco/contract";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { Forbidden, Unauthenticated } from "#access/AccessErrors.ts";
import {
  Authorizer,
  type Need,
  type ReadFailure,
  type RunFailure,
  type Seen,
  type Viewer,
} from "#access/Authorizer.ts";
import { NodePorts } from "#access/OrganisationService.ts";
import * as PermissionRules from "#access/PermissionRules.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as DomainRoutes from "#domains/DomainRoutes.ts";
import { RouteSignal } from "#domains/RouteSignal.ts";
import * as Locks from "#ops/Locks.ts";
import type { OperationBusy } from "#ops/OperationErrors.ts";
import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as HostPorts from "./HostPorts.ts";
import { fencedAddresses, fetchProject, networkOf, waitingOnGateway } from "./ProjectService.ts";
import { endScope } from "./ScopeLookup.ts";
import * as Deps from "./StartDependencyGraph.ts";
import {
  edges,
  fetchUnit,
  type Located,
  selectPorts,
  selectUnits,
  unitIn,
  withoutConfig,
} from "./UnitRows.ts";

type UnitFailure = Conflict | NotFound | Invalid;

export interface UnitRecord {
  readonly name: string;
  readonly kind: Catalog.UnitKind;
  readonly recipeId?: Ids.RecipeId | null | undefined;
  readonly limits?: Catalog.UnitLimits | undefined;
  readonly startsAfter?: ReadonlyArray<Ids.UnitId> | undefined;
  readonly wantedState?: Catalog.WantedState | undefined;
}

interface Shape {
  /** Lists units in `project` where the caller holds `power.read`; redacts `config` without `config.read`. */
  readonly list: (
    principal: PrincipalLoader.Principal,
    project: Ids.ProjectId,
  ) => Effect.Effect<Seen<ReadonlyArray<Catalog.Unit>>, ReadFailure<Forbidden | NotFound>>;
  readonly get: (
    principal: PrincipalLoader.Principal,
    unit: Ids.UnitId,
  ) => Effect.Effect<Seen<Catalog.Unit>, ReadFailure<Forbidden | NotFound>>;
  /** Allocates the next free bridge IP in the project's `/24` and inserts the unit record. */
  readonly create: (
    principal: PrincipalLoader.Principal,
    project: Ids.ProjectId,
    input: UnitRecord,
  ) => Effect.Effect<Catalog.Unit, RunFailure<UnitFailure | Conflict>>;
  /** Renames a unit; runtime/process/limit edits go through `UnitChanges`. */
  readonly update: (
    principal: PrincipalLoader.Principal,
    unit: Ids.UnitId,
    input: { readonly name?: string; readonly revision: number },
  ) => Effect.Effect<Catalog.Unit, RunFailure<Conflict | NotFound | Invalid | OperationBusy>>;
  readonly ports: (
    principal: PrincipalLoader.Principal,
    unit: Ids.UnitId,
  ) => Effect.Effect<Seen<ReadonlyArray<Catalog.UnitPort>>, ReadFailure<Forbidden | NotFound>>;
  /** Adds a container port and optionally claims a free `hostPort` within the organisation's ranges. */
  readonly addPort: (
    principal: PrincipalLoader.Principal,
    unit: Ids.UnitId,
    input: Catalog.PortCreate,
  ) => Effect.Effect<Catalog.UnitPort, RunFailure<Conflict | NotFound | OperationBusy>>;
  /**
   * Publishes, moves, or unpublishes a port while preserving its ID (and attached domains).
   * Moving or unpublishing an active host port requires the unit to be stopped.
   */
  readonly updatePort: (
    principal: PrincipalLoader.Principal,
    unit: Ids.UnitId,
    port: Ids.PortId,
    input: Catalog.PortUpdate,
  ) => Effect.Effect<Catalog.UnitPort, RunFailure<Conflict | NotFound | OperationBusy>>;
  /** Removes a port; requires the unit to be stopped if the port is published on a host port. */
  readonly removePort: (
    principal: PrincipalLoader.Principal,
    unit: Ids.UnitId,
    port: Ids.PortId,
  ) => Effect.Effect<void, RunFailure<Conflict | NotFound | OperationBusy>>;
}

export class Units extends Context.Service<Units, Shape>()("alloco/catalog/Units") {}

const FIRST_HOST = 2;
const LAST_HOST = 254;

const AddressRow = Schema.Struct({ bridge_ip: Schema.String });
const TargetRow = Schema.Struct({
  id: Ids.UnitId,
  project_id: Ids.ProjectId,
  organisation_id: Ids.OrgId,
});
const encodeLimits = Schema.encodeEffect(Schema.fromJsonString(Catalog.UnitLimits));

const { cpuMillis: CPU, memoryMiB: MEMORY, pidsLimit: PIDS } = Catalog.LIMIT_BOUNDS;

/** States where the engine does not hold published host port bindings (crash restarts reuse the container). */
const QUIET_STATES: ReadonlyArray<Catalog.Unit["observedState"]> = [
  null,
  "new",
  "stopped",
  "halted",
];

const isQuiet = (located: Located) =>
  !located.unconfirmed && QUIET_STATES.includes(located.unit.observedState);

const refuseLiveHostPort = (located: Located, port: Catalog.UnitPort) =>
  port.hostPort !== null && !isQuiet(located)
    ? Effect.fail(
        Conflict.make({
          code: "port_live",
          detail: "Stop the server before changing or unpublishing a live public port.",
        }),
      )
    : Effect.void;

const within = (value: number, bounds: { readonly min: number; readonly max: number }) =>
  Number.isSafeInteger(value) && value >= bounds.min && value <= bounds.max;

const checkLimits = (limits: Catalog.UnitLimits) =>
  within(limits.cpuMillis, CPU) &&
  within(limits.memoryMiB, MEMORY) &&
  within(limits.pidsLimit, PIDS)
    ? Effect.succeed(limits)
    : Effect.fail(
        Invalid.make({
          code: "invalid_limits",
          detail:
            `CPU millis must be ${CPU.min}–${CPU.max}, memory ${MEMORY.min}–${MEMORY.max} MiB ` +
            `and the process limit ${PIDS.min}–${PIDS.max}, each a whole number.`,
        }),
      );

const limitsJson = (limits: Catalog.UnitLimits) =>
  encodeLimits(limits).pipe(Effect.catchTags({ SchemaError: Effect.die }));

const encodeMods = Schema.encodeEffect(Schema.fromJsonString(Catalog.UnitMods));

/** Allocates the lowest unused and unfenced IP in `project.subnet`. */
const freeAddress = Effect.fn("Units.freeAddress")(function* (project: Catalog.Project) {
  const sql = yield* ReadSql;
  const network = networkOf(project.subnet);
  const rows = yield* sql`
    SELECT bridge_ip FROM unit WHERE project_id = ${project.id} AND deleted_at IS NULL
  `.pipe(Rows.all(AddressRow));
  const fenced = yield* fencedAddresses(network);
  const taken = new Set([...Arr.map(rows, (row) => row.bridge_ip), ...fenced]);
  const host = Arr.findFirst(
    Arr.range(FIRST_HOST, LAST_HOST),
    (n) => !taken.has(`${network}.${n}`),
  );
  if (host._tag === "None") {
    return yield* Conflict.make({
      code: "subnet_exhausted",
      detail: `No address is free in this project.${waitingOnGateway(fenced.length)}`,
    });
  }
  return `${network}.${host.value}`;
});

const refuseTakenName = Effect.fn("Units.refuseTakenName")(function* (
  project: Ids.ProjectId,
  name: string,
  except: Ids.UnitId | null,
) {
  const sql = yield* ReadSql;
  const taken = yield* sql`
    SELECT id FROM unit
    WHERE project_id = ${project} AND name = ${name} AND deleted_at IS NULL AND id IS NOT ${except}
  `.pipe(Rows.ids);
  if (taken.length > 0) {
    return yield* Conflict.make({
      code: "name_taken",
      detail: `A server named ${name} already exists in this project. Choose another name.`,
    });
  }
});

const requireRecipe = Effect.fn("Units.requireRecipe")(function* (recipe: Ids.RecipeId | null) {
  if (recipe === null) return;
  const sql = yield* ReadSql;
  const found = yield* sql`
    SELECT id FROM recipe WHERE id = ${recipe} AND deleted_at IS NULL
  `.pipe(Rows.ids);
  if (found.length === 0) {
    return yield* NotFound.make({ resource: recipe });
  }
});

const sharedWith = (org: Ids.OrgId, target: typeof TargetRow.Type) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id FROM share
      WHERE revoked_at IS NULL AND receiving_organisation_id = ${org}
        AND scope = ${Access.unitScope(target.id)}
    `.pipe(
      Rows.ids,
      Effect.map((rows) => rows.length > 0),
    ),
  );

/** Whether `principal` holds something at, above or inside `scope`: whether it sees that place. */
export const callerReaches = (principal: PrincipalLoader.Principal) =>
  Effect.fn("Units.callerReaches")(function* (scope: Access.Scope) {
    const now = yield* Clock.currentTimeMillis;
    const loaded = yield* PrincipalLoader.loadSubject(principal, now);
    const place = (yield* PrincipalLoader.resolvePlaces([scope])).get(scope);
    return place !== undefined && PermissionRules.reach(loaded.subject, place) !== "none";
  });

export const callerSees =
  (principal: PrincipalLoader.Principal): Sees =>
  (unit) =>
    callerReaches(principal)(Access.unitScope(unit));

const UNREACHABLE =
  "A unit starts after units of its own organisation that you can see, or units shared with it.";

export type Sees = (
  unit: Ids.UnitId,
) => Effect.Effect<boolean, Unauthenticated | SqlError.SqlError, ReadSql>;

/**
 * Returns the first ID in `startsAfter` that is missing, unreachable, or unshared.
 * Missing and unreachable IDs produce the same error to prevent cross-tenant existence probing.
 * A unit of its own organisation must be one the caller sees, unless the server already starts
 * after it: keeping it reaches nothing new.
 */
const unreachableDependency = Effect.fn("Units.unreachableDependency")(function* (
  owner: { readonly org: Ids.OrgId },
  startsAfter: ReadonlyArray<Ids.UnitId>,
  kept: ReadonlyArray<Ids.UnitId>,
  sees: Sees,
) {
  const sql = yield* ReadSql;
  const found =
    startsAfter.length === 0
      ? []
      : yield* sql`
          SELECT u.id, u.project_id, p.organisation_id
          FROM unit u JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
          WHERE u.deleted_at IS NULL AND ${sql.in("u.id", startsAfter)}
        `.pipe(Rows.all(TargetRow));
  for (const id of startsAfter) {
    const target = Arr.findFirst(found, (row) => row.id === id);
    const reachable =
      target._tag === "Some" &&
      ((target.value.organisation_id === owner.org && (kept.includes(id) || (yield* sees(id)))) ||
        (yield* sharedWith(owner.org, target.value)));
    if (!reachable) return id;
  }
  return undefined;
});

const checkReach = Effect.fn("Units.checkReach")(function* (
  owner: { readonly org: Ids.OrgId },
  startsAfter: ReadonlyArray<Ids.UnitId>,
  kept: ReadonlyArray<Ids.UnitId>,
  sees: Sees,
) {
  const wanted = Arr.dedupe(startsAfter);
  const unreachable = yield* unreachableDependency(owner, wanted, kept, sees);
  if (unreachable !== undefined) {
    return yield* Invalid.make({
      code: "invalid_dependency",
      detail: `${unreachable}: ${UNREACHABLE}`,
    });
  }
  return wanted;
});

const DeletingRow = Schema.Struct({ name: Schema.String });

/** Rejects dependencies on units currently locked by an in-flight `unit.delete` operation. */
const refuseDeleting = Effect.fn("Units.refuseDeleting")(function* (
  units: ReadonlyArray<Ids.UnitId>,
) {
  if (units.length === 0) return;
  const sql = yield* ReadSql;
  const deleting = yield* sql`
    SELECT u.name FROM unit u
    JOIN operation_lock l ON l.resource_key = 'unit:' || u.id
    JOIN operation o ON o.id = l.operation_id AND o.kind = 'unit.delete'
    WHERE ${sql.in("u.id", units)} ORDER BY u.name LIMIT 1
  `.pipe(Rows.all(DeletingRow));
  const [first] = deleting;
  if (first === undefined) return;
  return yield* Invalid.make({
    code: "invalid_dependency",
    detail: `${first.name} is being deleted. Pick another server to start after.`,
  });
});

const checkDependencies = Effect.fn("Units.checkDependencies")(function* (
  owner: { readonly unit: Ids.UnitId; readonly org: Ids.OrgId },
  startsAfter: ReadonlyArray<Ids.UnitId>,
  kept: ReadonlyArray<Ids.UnitId>,
  sees: Sees,
) {
  const wanted = yield* checkReach(owner, startsAfter, kept, sees);
  yield* refuseDeleting(wanted);
  const current = yield* edges;
  const cycle = Deps.wouldCreateCycle(current, owner.unit, wanted);
  if (cycle !== undefined) {
    const steps = yield* seenSteps(cycle, owner.unit, sees);
    return yield* Invalid.make({
      code: "dependency_cycle",
      detail: `The start order would loop: ${Arr.join(steps, " → ")}.`,
    });
  }
  return wanted;
});

/**
 * A loop's servers as the caller is told them: the one it edits and those `sees` allows by ID, and
 * each run of the rest counted, as a loop may pass through another organisation's servers.
 */
const seenSteps = Effect.fn("Units.seenSteps")(function* (
  cycle: ReadonlyArray<string>,
  edited: Ids.UnitId,
  sees: Sees,
) {
  const steps: Array<string> = [];
  let hidden = 0;
  for (const unit of cycle) {
    if (unit === edited || (yield* sees(Ids.UnitId.make(unit)))) {
      if (hidden > 0) steps.push(`${hidden} other server${hidden === 1 ? "" : "s"}`);
      hidden = 0;
      steps.push(unit);
    } else {
      hidden += 1;
    }
  }
  return steps;
});

const writeDependencies = Effect.fn("Units.writeDependencies")(function* (
  unit: Ids.UnitId,
  startsAfter: ReadonlyArray<Ids.UnitId>,
) {
  const sql = yield* WriteSql;
  yield* sql`DELETE FROM unit_dependency WHERE unit_id = ${unit}`;
  yield* Effect.forEach(
    startsAfter,
    (after) => sql`
      INSERT INTO unit_dependency (unit_id, starts_after_unit_id) VALUES (${unit}, ${after})
    `,
    { concurrency: 1, discard: true },
  );
});

export const insertUnit = Effect.fn("Units.insertUnit")(function* (
  principal: PrincipalLoader.Principal,
  id: Ids.UnitId,
  project: Catalog.Project,
  input: UnitRecord,
) {
  const sql = yield* WriteSql;
  yield* refuseTakenName(project.id, input.name, null);
  yield* requireRecipe(input.recipeId ?? null);
  const limits = yield* checkLimits(input.limits ?? Catalog.DEFAULT_LIMITS);
  const startsAfter = yield* checkDependencies(
    { unit: id, org: project.organisationId },
    input.startsAfter ?? [],
    [],
    callerSees(principal),
  );
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO unit
      (id, project_id, name, kind, recipe_id, bridge_ip, limits_json, wanted_state, created_at,
        updated_at)
    VALUES (${id}, ${project.id}, ${input.name}, ${input.kind}, ${input.recipeId ?? null},
      ${yield* freeAddress(project)}, ${yield* limitsJson(limits)},
      ${input.wantedState ?? "stopped"}, ${now}, ${now})
  `;
  yield* writeDependencies(id, startsAfter);
  return id;
});

const ReleasedRow = Schema.Struct({
  id: Ids.DomainClaimId,
  kind: Schema.Literals(["http", "direct"]),
});

/** One `resource.deleted` per domain that went with its port or unit. */
const domainsGone = (
  unit: Ids.UnitId,
  released: ReadonlyArray<typeof ReleasedRow.Type>,
  now: number,
) =>
  Arr.map(released, (row) =>
    resourceDeleted({ scope: Access.unitScope(unit), resourceId: row.id, now }),
  );

/** As `domainsGone`, for a unit that lives on: its primary domain may have been among them. */
const domainsReleased = (
  unit: Ids.UnitId,
  released: ReadonlyArray<typeof ReleasedRow.Type>,
  now: number,
) =>
  released.length === 0
    ? []
    : [
        ...domainsGone(unit, released, now),
        resourceChanged({
          scope: Access.unitScope(unit),
          resourceId: unit,
          revision: null,
          kind: "unit",
          now,
        }),
      ];

const DependantRow = Schema.Struct({
  unit_id: Ids.UnitId,
  name: Schema.String,
  project_id: Ids.ProjectId,
});

export const seesNone: Sees = () => Effect.succeed(false);

export const refuseDependants = Effect.fn("Units.refuseDependants")(function* (
  located: Located,
  sees: Sees,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT d.unit_id, u.name, u.project_id FROM unit_dependency d
    JOIN unit u ON u.id = d.unit_id AND u.deleted_at IS NULL
    WHERE d.starts_after_unit_id = ${located.unit.id} ORDER BY u.name
  `.pipe(Rows.all(DependantRow));
  if (rows.length === 0) return;
  const named: Array<string> = [];
  for (const row of rows) {
    if (row.project_id === located.unit.projectId && (yield* sees(row.unit_id))) {
      named.push(row.name);
    }
  }
  const rest = rows.length - named.length;
  const others = `${rest} ${named.length === 0 ? "" : "other "}server${rest === 1 ? "" : "s"}`;
  const who = [...named, ...(rest === 0 ? [] : [others])];
  return yield* Invalid.make({
    code: "invalid_dependency",
    detail: `${Arr.join(who, ", ")} ${rows.length === 1 ? "starts" : "start"} after ${located.unit.name}. Change their start order first.`,
  });
});

/** Soft-deletes `located` (trigger `units_retire` cleans up config rows) and returns commit events and dropped route count. */
export const retireUnit = Effect.fn("Units.retireUnit")(function* (
  located: Located,
  actor: Access.Actor,
  now: number,
) {
  const sql = yield* WriteSql;
  const released = yield* sql`
    SELECT d.id, d.kind FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
    WHERE p.unit_id = ${located.unit.id}
  `.pipe(Rows.all(ReleasedRow));
  // Path routes of other domains to this unit's ports go with them.
  const rerouted = yield* DomainRoutes.rerouteReferrers({ unit: located.unit.id }, now);
  const routed = Arr.filter(released, (row) => row.kind === "http").length + rerouted.length;
  yield* sql`DELETE FROM pin WHERE unit_id = ${located.unit.id}`;
  const [rights, alerts] = yield* EndedAlerts.during(
    Effect.andThen(
      sql`
        UPDATE unit SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${located.unit.id}
      `,
      endScope(
        { scope: Access.unitScope(located.unit.id), id: located.unit.id },
        { actor, org: located.organisationId },
        now,
      ),
    ),
  );
  const events = [
    ...rights,
    ...alerts,
    ...domainsGone(located.unit.id, released, now),
    ...rerouted,
    resourceDeleted({
      scope: Access.projectScope(located.unit.projectId),
      resourceId: located.unit.id,
      now,
    }),
  ];
  return { events, routed };
});

export interface RecordUpdate {
  readonly name?: string | undefined;
  readonly revision: number;
  readonly limits?: Catalog.UnitLimits | undefined;
  readonly startsAfter?: ReadonlyArray<Ids.UnitId> | undefined;
  readonly mods?: Catalog.UnitMods | null | undefined;
}

const sameMods = (a: Catalog.UnitMods | null, b: Catalog.UnitMods | null) =>
  a?.game === b?.game && a?.directory === b?.directory;

const sameLimits = (a: Catalog.UnitLimits, b: Catalog.UnitLimits) =>
  a.cpuMillis === b.cpuMillis && a.memoryMiB === b.memoryMiB && a.pidsLimit === b.pidsLimit;

export const sameUnits = (a: ReadonlyArray<Ids.UnitId>, b: ReadonlyArray<Ids.UnitId>) => {
  const left = Arr.dedupe(a);
  const right = Arr.dedupe(b);
  return left.length === right.length && Arr.every(left, (unit) => right.includes(unit));
};

const recordChanges = (unit: Catalog.Unit, input: RecordUpdate) =>
  (input.name !== undefined && input.name !== unit.name) ||
  (input.limits !== undefined && !sameLimits(input.limits, unit.limits)) ||
  (input.startsAfter !== undefined && !sameUnits(input.startsAfter, unit.startsAfter)) ||
  (input.mods !== undefined && !sameMods(input.mods, unit.mods));

/** The answer to an edit made against a revision of `unit` that is no longer its own. */
export const staleUnit = (unit: Catalog.Unit, requested: number) =>
  Conflict.make({
    code: "stale_revision",
    detail: `The server changed (revision ${unit.revision}, requested ${requested}). Reload and retry.`,
  });

/**
 * Updates catalog fields inside the caller's transaction with optimistic revision locking.
 * Skips the write and revision bump when nothing changed and `touched` is false; callers handle
 * budget admission and live limit updates separately.
 */
export const updateRecord = Effect.fn("Units.updateRecord")(function* (
  sees: Sees,
  current: Located,
  input: RecordUpdate,
  touched: boolean,
) {
  const sql = yield* WriteSql;
  const { unit } = current;
  if (input.revision !== unit.revision) return yield* staleUnit(unit, input.revision);
  const changes = recordChanges(unit, input);
  if (!changes && !touched) return false;
  const name = input.name ?? unit.name;
  yield* refuseTakenName(unit.projectId, name, unit.id);
  const limits = yield* checkLimits(input.limits ?? unit.limits);
  if (input.startsAfter !== undefined) {
    const wanted = yield* checkDependencies(
      { unit: unit.id, org: current.organisationId },
      input.startsAfter,
      unit.startsAfter,
      sees,
    );
    yield* writeDependencies(unit.id, wanted);
  }
  if (input.mods !== undefined && !sameMods(input.mods, unit.mods) && unit.recipeId !== null) {
    return yield* Conflict.make({
      code: "mods_from_recipe",
      detail: "This server's mods come from its recipe. Change the recipe to change them.",
    });
  }
  const mods = input.mods === undefined ? unit.mods : input.mods;
  const modsJson =
    unit.recipeId === null && mods !== null
      ? yield* encodeMods(mods).pipe(Effect.catchTags({ SchemaError: Effect.die }))
      : null;
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    UPDATE unit SET name = ${name}, limits_json = ${yield* limitsJson(limits)},
      mods_json = ${modsJson},
      revision = revision + 1, updated_at = ${now}
    WHERE id = ${unit.id}
  `;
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

const claimHostPort = Effect.fn("Units.claimHostPort")(function* (
  org: Ids.OrgId,
  hostPort: number,
  protocol: Catalog.Protocol,
  context: PortContext,
) {
  const sql = yield* ReadSql;
  const port = `Port ${hostPort}/${protocol}`;
  const unavailable = (detail: string) => Conflict.make({ code: "port_unavailable", detail });
  if (context.nodePorts.includes(hostPort))
    return yield* unavailable(`${port} is reserved for the node. Choose another port.`);
  const ranges = yield* sql`
    SELECT id FROM port_range
    WHERE organisation_id = ${org} AND released_at IS NULL
      AND from_port <= ${hostPort} AND to_port >= ${hostPort}
  `.pipe(Rows.ids);
  if (ranges.length === 0) {
    return yield* unavailable(
      `${port} is outside the organisation's port ranges. Choose a port in an allowed range.`,
    );
  }
  const claimed = yield* sql`
    SELECT port_id AS id FROM port_claim WHERE host_port = ${hostPort} AND protocol = ${protocol}
  `.pipe(Rows.ids);
  if (claimed.length > 0) {
    return yield* unavailable(`${port} is published by another server. Choose another port.`);
  }
  if (context.inUse !== undefined && HostPorts.holds(context.inUse, protocol, hostPort)) {
    return yield* unavailable(
      `${port} is in use by a process outside alloco. Choose another port.`,
    );
  }
});

export const insertPort = Effect.fn("Units.insertPort")(function* (
  located: Located,
  input: Catalog.PortCreate,
  context: PortContext,
) {
  const sql = yield* WriteSql;
  const unit = located.unit.id;
  const existing = yield* sql`
    SELECT id FROM unit_port
    WHERE unit_id = ${unit} AND container_port = ${input.containerPort}
      AND protocol = ${input.protocol}
  `.pipe(Rows.ids);
  if (existing.length > 0) {
    return yield* Conflict.make({
      code: "port_exists",
      detail: `Port ${input.containerPort}/${input.protocol} already exists on this server.`,
    });
  }
  const hostPort = input.hostPort ?? null;
  if (hostPort !== null) {
    yield* claimHostPort(located.organisationId, hostPort, input.protocol, context);
  }
  const id = yield* Ids.make("prt");
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO unit_port (id, unit_id, container_port, protocol, http, created_at)
    VALUES (${id}, ${unit}, ${input.containerPort}, ${input.protocol},
      ${input.http === true ? 1 : 0}, ${now})
  `;
  if (hostPort !== null) {
    yield* sql`
      INSERT INTO port_claim (host_port, protocol, port_id, created_at)
      VALUES (${hostPort}, ${input.protocol}, ${id}, ${now})
    `;
  }
  return id;
});

const portOf = (unit: Ids.UnitId, port: Ids.PortId) =>
  Effect.flatMap(selectPorts(unit), (ports) => {
    const found = Arr.findFirst(ports, (candidate) => candidate.id === port);
    return found._tag === "Some"
      ? Effect.succeed(found.value)
      : Effect.fail(NotFound.make({ resource: port }));
  });

const configGated = (viewer: Viewer, unit: Catalog.Unit) =>
  Effect.map(
    viewer.decide({ action: "config.read", targets: { scope: Access.unitScope(unit.id) } }),
    (decision) => (decision.status === "allow" ? unit : withoutConfig(unit)),
  );

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;
  const nodePorts = yield* NodePorts;
  const hostPorts = yield* HostPorts.HostPorts;
  /** A running server's next (crash) restart must find the port free, so only a quiet one stages. */
  const portContext = (located: Located, inUse: HostPorts.InUse): PortContext => ({
    nodePorts,
    inUse: isQuiet(located) ? undefined : inUse,
  });

  const wakeGatewayIf = (released: number) => (released > 0 ? [routeSignal.wake] : []);

  const list: Shape["list"] = (principal, project) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const sql = yield* ReadSql;
        const scope = Access.projectScope(project);
        yield* viewer.reached(scope);
        yield* fetchProject(project);
        const units = yield* selectUnits(sql.and([sql`u.project_id = ${project}`]));
        const readable = yield* Effect.filter(units, ({ unit }) =>
          Effect.map(
            viewer.decide({ action: "power.read", targets: { unit: unit.id } }),
            (decision) => decision.status === "allow",
          ),
        );
        return yield* Effect.forEach(readable, ({ unit }) => configGated(viewer, unit), {
          concurrency: 1,
        });
      }),
    );

  const get: Shape["get"] = (principal, unit) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("power.read", { unit }),
        Effect.flatMap(fetchUnit(unit), (located) => configGated(viewer, located.unit)),
      ),
    );

  const create: Shape["create"] = (principal, project, input) =>
    authorizer.run(
      principal,
      "unit.create",
      { project },
      Effect.fn("Units.create")(function* (proof) {
        const owner = yield* fetchProject(proof.targets.project);
        const minted = yield* Ids.make("unt");
        const id = yield* insertUnit(principal, minted, owner, input);
        const { unit } = yield* fetchUnit(id);
        const now = yield* Clock.currentTimeMillis;
        return {
          result: unit,
          events: [
            resourceChanged({
              scope: Access.projectScope(owner.id),
              resourceId: id,
              revision: unit.revision,
              kind: "unit",
              now,
            }),
          ],
        };
      }),
    );

  /** An edit, and resizing too where it changes the limits: they spend the budget. */
  const editNeeds = (unit: Ids.UnitId, input: RecordUpdate) =>
    Effect.map(
      Effect.option(fetchUnit(unit)),
      (current): Arr.NonEmptyReadonlyArray<Need<"unit.update" | "unit.resize">> => {
        const edit = { action: "unit.update", targets: { unit } } as const;
        const resized =
          input.limits !== undefined &&
          Option.isSome(current) &&
          !sameLimits(input.limits, current.value.unit.limits);
        return resized ? [edit, { action: "unit.resize", targets: { unit } }] : [edit];
      },
    );

  const update: Shape["update"] = (principal, unit, input) =>
    authorizer.runNeeding(
      principal,
      () => editNeeds(unit, input),
      Effect.fn("Units.update")(function* (proof) {
        const current = yield* fetchUnit(proof.targets.unit);
        yield* Locks.assertUnlocked([Locks.unitLock(current.unit.id)]);
        const changed = yield* updateRecord(callerSees(principal), current, input, false);
        const { unit: updated } = yield* fetchUnit(current.unit.id);
        const now = yield* Clock.currentTimeMillis;
        return {
          result: updated,
          events: changed
            ? [
                resourceChanged({
                  scope: Access.unitScope(updated.id),
                  resourceId: updated.id,
                  revision: updated.revision,
                  kind: "unit",
                  now,
                }),
              ]
            : [],
        };
      }),
    );

  const ports: Shape["ports"] = (principal, unit) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("network.read", { scope: Access.unitScope(unit) }),
        Effect.andThen(fetchUnit(unit), selectPorts(unit)),
      ),
    );

  const addPort: Shape["addPort"] = (principal, unit, input) =>
    Effect.flatMap(hostPorts.inUse, (inUse) =>
      authorizer.run(
        principal,
        "network.write",
        { scope: Access.unitScope(unit) },
        Effect.fn("Units.addPort")(function* (proof) {
          const target = yield* unitIn(proof.targets.scope);
          const located = yield* fetchUnit(target);
          yield* Locks.assertUnlocked([Locks.unitLock(located.unit.id)]);
          const id = yield* insertPort(located, input, portContext(located, inUse));
          const now = yield* Clock.currentTimeMillis;
          return {
            result: yield* portOf(located.unit.id, id),
            events: [
              resourceChanged({
                scope: Access.unitScope(located.unit.id),
                resourceId: id,
                revision: null,
                kind: "port",
                now,
              }),
            ],
          };
        }),
      ),
    );

  const updatePort: Shape["updatePort"] = (principal, unit, port, input) =>
    Effect.flatMap(hostPorts.inUse, (inUse) =>
      authorizer.run(
        principal,
        "network.write",
        { scope: Access.unitScope(unit) },
        Effect.fn("Units.updatePort")(function* (proof) {
          const sql = yield* WriteSql;
          const target = yield* unitIn(proof.targets.scope);
          const located = yield* fetchUnit(target);
          const found = yield* portOf(target, port);
          yield* Locks.assertUnlocked([Locks.unitLock(target)]);
          if (found.hostPort === input.hostPort) return { result: found, events: [] };
          yield* refuseLiveHostPort(located, found);
          const now = yield* Clock.currentTimeMillis;
          yield* sql`DELETE FROM port_claim WHERE port_id = ${found.id}`;
          // A direct domain names a published port: unpublishing it releases the domain.
          const released =
            input.hostPort === null
              ? yield* sql`
                  DELETE FROM domain_claim WHERE port_id = ${found.id} AND kind = 'direct'
                  RETURNING id, kind
                `.pipe(Rows.all(ReleasedRow))
              : [];
          if (input.hostPort !== null) {
            yield* claimHostPort(
              located.organisationId,
              input.hostPort,
              found.protocol,
              portContext(located, inUse),
            );
            yield* sql`
            INSERT INTO port_claim (host_port, protocol, port_id, created_at)
            VALUES (${input.hostPort}, ${found.protocol}, ${found.id}, ${now})
          `;
          }
          return {
            result: yield* portOf(target, found.id),
            events: [
              resourceChanged({
                scope: Access.unitScope(target),
                resourceId: found.id,
                revision: null,
                kind: "port",
                now,
              }),
              ...domainsReleased(target, released, now),
            ],
          };
        }),
      ),
    );

  const removePort: Shape["removePort"] = (principal, unit, port) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      Effect.fn("Units.removePort")(function* (proof) {
        const sql = yield* WriteSql;
        const target = yield* unitIn(proof.targets.scope);
        const located = yield* fetchUnit(target);
        const found = yield* portOf(target, port);
        yield* Locks.assertUnlocked([Locks.unitLock(target)]);
        yield* refuseLiveHostPort(located, found);
        yield* sql`DELETE FROM port_claim WHERE port_id = ${found.id}`;
        const now = yield* Clock.currentTimeMillis;
        const rerouted = yield* DomainRoutes.rerouteReferrers({ port: found.id }, now);
        const released = yield* sql`
          DELETE FROM domain_claim WHERE port_id = ${found.id} RETURNING id, kind
        `.pipe(Rows.all(ReleasedRow));
        yield* sql`DELETE FROM unit_port WHERE id = ${found.id}`;
        return {
          result: undefined,
          events: [
            ...domainsReleased(target, released, now),
            ...rerouted,
            resourceDeleted({ scope: Access.unitScope(target), resourceId: found.id, now }),
          ],
          hotUpdates: wakeGatewayIf(
            Arr.filter(released, (row) => row.kind === "http").length + rerouted.length,
          ),
        };
      }),
    );

  return Units.of({ list, get, create, update, ports, addPort, updatePort, removePort });
});

export const layer = Layer.effect(Units, make);
