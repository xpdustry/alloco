/**
 * What an organisation's servers use of its CPU and memory budget, summed from the catalog.
 *
 * A unit counts while it is active, or while an operation holds it and it is wanted running or the
 * operation is about it. A server stopped only for another's volume does not count. It counts for
 * the larger of its saved limits and the ones its container has. Builds and archive jobs only have
 * to fit in what is left. Admission runs in the one write transaction, so two starts cannot both
 * take the last of it.
 */
import { Access, Bytes, Catalog, type Events, Ids, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import { BudgetExceeded } from "./OperationErrors.ts";

/** The states in which a unit counts without an operation that holds it. */
const ACTIVE = ["starting", "running", "stopping", "waiting"] as const;
const ACTIVE_STATES = `('${Arr.join(ACTIVE, "', '")}')`;

const isActive = Schema.is(Schema.Literals(ACTIVE));

/** Whether a unit in `state` counts against its organisation's budget. */
export const holdsBudget = (state: Events.UnitState) => isActive(state);

const heldUnits = (sql: Query, orgs: ReadonlyArray<Ids.OrgId> | undefined) => sql`
  SELECT u.id AS unitId, p.organisation_id AS organisationId,
    max(
      json_extract(u.limits_json, '$.cpuMillis'),
      coalesce(json_extract(u.applied_limits_json, '$.cpuMillis'), 0)
    ) AS cpuMillis,
    max(
      json_extract(u.limits_json, '$.memoryMiB'),
      coalesce(json_extract(u.applied_limits_json, '$.memoryMiB'), 0)
    ) AS memoryMiB,
    coalesce(u.observed_state IN ${sql.literal(ACTIVE_STATES)}, 0) AS active,
    l.operation_id AS operationId, coalesce(u.observed_at, u.updated_at) AS since
  FROM unit u
  JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
  LEFT JOIN operation_lock l ON l.resource_key = 'unit:' || u.id
  LEFT JOIN operation op ON op.id = l.operation_id
  WHERE u.deleted_at IS NULL AND (
    active OR (l.operation_id IS NOT NULL AND (u.wanted_state = 'running' OR op.scope = 'unit:' || u.id))
  ) ${orgs === undefined ? sql`` : sql`AND ${sql.in("p.organisation_id", orgs)}`}
`;

const HeldRow = Schema.Struct({
  unitId: Ids.UnitId,
  organisationId: Ids.OrgId,
  cpuMillis: Schema.Int,
  memoryMiB: Schema.Int,
  active: Schema.BooleanFromBit,
  operationId: Schema.NullOr(Ids.OperationId),
  since: Schema.DateTimeUtcFromMillis,
});

export const holds = (orgs?: ReadonlyArray<Ids.OrgId>) =>
  ReadSql.use((sql) => sql`${heldUnits(sql, orgs)} ORDER BY u.id`).pipe(Rows.all(HeldRow));

export interface Needs {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
}

const StandingRow = Schema.Struct({
  cpuBudget: Schema.NullOr(Schema.Int),
  memoryBudget: Schema.NullOr(Schema.Int),
  diskBudget: Schema.NullOr(Schema.Int),
  cpu: Schema.Int,
  memoryMiB: Schema.Int,
  disk: Schema.Finite,
});

/** An organisation's budget, and what its units but `except` and all its volumes take of it. */
const readStanding = (org: Ids.OrgId, except: Ids.UnitId | null) =>
  ReadSql.use(
    (sql) => sql`
      SELECT o.budget_cpu_millis AS cpuBudget, o.budget_memory_bytes AS memoryBudget,
        o.budget_disk_bytes AS diskBudget, r.*, v.*
      FROM organisation o, (
        SELECT coalesce(sum(cpuMillis), 0) AS cpu, coalesce(sum(memoryMiB), 0) AS memoryMiB
        FROM (${heldUnits(sql, [org])}) WHERE unitId IS NOT ${except}
      ) r, (
        SELECT total(v.cap_bytes) AS disk
        FROM volume v JOIN project p ON p.id = v.project_id AND p.deleted_at IS NULL
        WHERE p.organisation_id = ${org} AND v.deleted_at IS NULL
      ) v WHERE o.id = ${org} AND o.deleted_at IS NULL
    `,
  ).pipe(Rows.oneOption(StandingRow));

/** Refuses what does not fit beside the other units. What is no more than `from` always fits. */
const admit = Effect.fn("BudgetUsage.admit")(function* (
  org: Ids.OrgId,
  needs: Needs,
  except: Ids.UnitId | null,
  from: Needs = { cpuMillis: -1, memoryBytes: -1 },
) {
  const found = yield* readStanding(org, except);
  if (Option.isNone(found)) return yield* Effect.die(`organisation ${org} does not exist`);
  const { cpuBudget, memoryBudget, cpu, memoryMiB } = found.value;
  const memory = memoryMiB * Bytes.MiB;
  for (const [resource, requested, before, budget, held] of [
    ["cpu", needs.cpuMillis, from.cpuMillis, cpuBudget, cpu],
    ["memory", needs.memoryBytes, from.memoryBytes, memoryBudget, memory],
  ] as const) {
    if (budget === null || requested <= before) continue;
    const available = Math.max(0, budget - held);
    if (requested > available) {
      return yield* BudgetExceeded.make({ resource, requested, available, budget });
    }
  }
});

const needsOf = ({ cpuMillis, memoryMiB }: Catalog.UnitLimits): Needs => ({
  cpuMillis,
  memoryBytes: memoryMiB * Bytes.MiB,
});

const UnitRow = Schema.Struct({ org: Ids.OrgId, state: Schema.NullOr(Schema.String) });

const unitOf = (unitId: Ids.UnitId) =>
  ReadSql.use(
    (sql) => sql`
      SELECT p.organisation_id AS org, u.observed_state AS state
      FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${unitId}
    `,
  ).pipe(Rows.one(UnitRow));

/** Admits a unit at `limits`, in the caller's transaction. */
export const admitUnit = Effect.fn("BudgetUsage.admitUnit")(function* (
  unitId: Ids.UnitId,
  limits: Catalog.UnitLimits,
) {
  const { org } = yield* unitOf(unitId);
  yield* admit(org, needsOf(limits), unitId);
});

/** Admits what an active unit's limits grow by. One that is not active is admitted as it starts. */
export const admitGrowth = Effect.fn("BudgetUsage.admitGrowth")(function* (
  unitId: Ids.UnitId,
  limits: Catalog.UnitLimits,
  from: Catalog.UnitLimits,
) {
  const { org, state } = yield* unitOf(unitId);
  if (isActive(state)) yield* admit(org, needsOf(limits), unitId, needsOf(from));
});

/** Admits a build or a job, which must fit in what is left. */
export const admitWork = (org: Ids.OrgId, needs: Needs) => admit(org, needs, null);

const leftOf = (budget: number | null, held: number) =>
  budget === null ? null : Math.max(Number.MIN_SAFE_INTEGER, budget - held);

const BudgetRow = Schema.Struct({
  organisationId: Ids.OrgId,
  cpuBudget: Schema.NullOr(Schema.Int),
  memoryBudget: Schema.NullOr(Schema.Int),
  diskBudget: Schema.NullOr(Schema.Int),
  disk: Schema.Finite,
});

const selectBudgets = (orgs: ReadonlyArray<Ids.OrgId>) =>
  ReadSql.use(
    (sql) => sql`
      SELECT o.id AS organisationId, o.budget_cpu_millis AS cpuBudget,
        o.budget_memory_bytes AS memoryBudget, o.budget_disk_bytes AS diskBudget,
        total(v.cap_bytes) AS disk
      FROM organisation o
      LEFT JOIN project p ON p.organisation_id = o.id AND p.deleted_at IS NULL
      LEFT JOIN volume v ON v.project_id = p.id AND v.deleted_at IS NULL
      WHERE ${sql.in("o.id", orgs)} AND o.deleted_at IS NULL GROUP BY o.id
    `,
  ).pipe(Rows.all(BudgetRow));

const usagesOf = Effect.fn("BudgetUsage.usagesOf")(function* (orgs: ReadonlyArray<Ids.OrgId>) {
  const budgets = yield* selectBudgets(orgs);
  const held = yield* holds(orgs);
  const heldAt = Arr.groupBy(held, ({ organisationId }) => organisationId);
  return budgets.map((row): Runtime.OrganisationUsage => {
    const { organisationId, cpuBudget, memoryBudget, diskBudget, disk } = row;
    const own = heldAt[organisationId] ?? [];
    const cpu = own.reduce((sum, { cpuMillis }) => sum + cpuMillis, 0);
    const memoryMiB = own.reduce((sum, hold) => sum + hold.memoryMiB, 0);
    return {
      organisationId,
      budget: Access.budgetFromBytes({
        cpuMillis: cpuBudget,
        memoryBytes: memoryBudget,
        diskBytes: diskBudget,
      }),
      held: { cpuMillis: cpu, memoryMiB, diskMiB: Math.ceil(disk / Bytes.MiB) },
      free: {
        cpuMillis: leftOf(cpuBudget, cpu),
        memoryBytes: leftOf(memoryBudget, memoryMiB * Bytes.MiB),
        diskBytes: leftOf(diskBudget, disk),
      },
      holds: Arr.map(own, (hold) => ({
        unitId: hold.unitId,
        cpuMillis: hold.cpuMillis,
        memoryMiB: hold.memoryMiB,
        ownerOperationId: hold.operationId,
        users: hold.active ? [{ kind: "runtime" }] : [],
        updatedAt: hold.since,
      })),
    };
  });
});

export const read = (principal: Principal, org: Ids.OrgId) =>
  Authorizer.use((authorizer) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("config.read", { scope: Access.orgScope(org) }),
        Effect.flatMap(
          usagesOf([org]),
          Rows.firstOr(() => NotFound.make({ resource: org })),
        ),
      ),
    ),
  );

/** The usage of each of `orgs` whose settings the caller may read. */
export const readAll = (principal: Principal, orgs: ReadonlyArray<Ids.OrgId>) =>
  Authorizer.use((authorizer) =>
    authorizer.read(principal, (viewer) =>
      Effect.flatMap(viewer.allowedOn("config.read", orgs.map(Access.orgScope)), (readable) =>
        usagesOf(orgs.filter((org) => readable.has(Access.orgScope(org)))),
      ),
    ),
  );
