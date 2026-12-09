/**
 * Organisation CPU and memory usage, computed directly from the catalog in SQLite.
 *
 * A unit counts once when it is active (`starting`, `running`, `stopping`, `waiting`) or when an
 * operation holds its `unit:` lock while the unit is wanted running or the operation is scoped to
 * that unit. Stopped sibling writers locked only for a shared volume backup, restore, or another
 * unit's operation do not count. Standalone workers (builds, archive jobs) are checked against
 * free room before starting and are not held in this sum.
 *
 * Each counted unit uses the larger of its saved `limits_json` and its container's
 * `applied_limits_json`, so an unapplied shrink never undercounts. Admission reads this sum inside
 * `CommitCoordinator`'s serialized write transaction so concurrent starts cannot oversubscribe.
 */
import { Access, Catalog, type Events, Ids, type Runtime } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { Authorizer, type ReadFailure, type Seen } from "#access/Authorizer.ts";
import { type Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ceilMiB, freeUnder, joinBytes, leftUnder, SplitSum } from "#store/ByteTotals.ts";
import { NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import { BudgetExceeded } from "./Errors.ts";

interface Shape {
  readonly read: (
    principal: Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<Runtime.OrganisationUsage>, ReadFailure<Forbidden | NotFound>>;
}

export class BudgetUsage extends Context.Service<BudgetUsage, Shape>()("alloco/ops/BudgetUsage") {}

const ACTIVE: ReadonlySet<Events.UnitState> = new Set([
  "starting",
  "running",
  "stopping",
  "waiting",
]);
/** Unit states that hold organisation budget even without an active operation lock. */
const ACTIVE_STATES = `(${Arr.join(
  Arr.map(Array.from(ACTIVE), (state) => `'${state}'`),
  ", ",
)})`;

/** Whether a unit in `state` counts against its organisation's budget. */
export const holdsBudget = (state: Events.UnitState) => ACTIVE.has(state);

const heldUnits = (sql: SqlClient.SqlClient, org: Ids.OrgId | undefined) => sql`
  SELECT u.id, p.organisation_id,
    max(
      json_extract(u.limits_json, '$.cpuMillis'),
      coalesce(json_extract(u.applied_limits_json, '$.cpuMillis'), 0)
    ) AS cpu,
    max(
      json_extract(u.limits_json, '$.memoryMiB'),
      coalesce(json_extract(u.applied_limits_json, '$.memoryMiB'), 0)
    ) AS memory_mib,
    coalesce(u.observed_state IN ${sql.literal(ACTIVE_STATES)}, 0) AS active,
    l.operation_id, coalesce(u.observed_at, u.updated_at) AS since
  FROM unit u
  JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
  LEFT JOIN operation_lock l ON l.resource_key = 'unit:' || u.id
  LEFT JOIN operation op ON op.id = l.operation_id
  WHERE u.deleted_at IS NULL
    AND (
      u.observed_state IN ${sql.literal(ACTIVE_STATES)}
      OR (
        l.operation_id IS NOT NULL
        AND (u.wanted_state = 'running' OR op.scope = 'unit:' || u.id)
      )
    )
    ${org === undefined ? sql`` : sql`AND p.organisation_id = ${org}`}
`;

const BudgetRow = Schema.Struct({
  budget_cpu_millis: Schema.NullOr(Schema.Int),
  budget_memory_bytes: Schema.NullOr(Schema.Int),
  budget_disk_bytes: Schema.NullOr(Schema.Int),
  cpu: Schema.Int,
  memory_mib: Schema.Int,
  disk_mib: SplitSum,
  disk_rest: SplitSum,
});

export interface Needs {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
}

const MIB = BigInt(Bytes.MiB);

const readStanding = (org: Ids.OrgId, except: Ids.UnitId | null) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      WITH h AS (${heldUnits(sql, org)}), r AS (
        SELECT coalesce(sum(cpu), 0) AS cpu, coalesce(sum(memory_mib), 0) AS memory_mib
        FROM h WHERE id IS NOT ${except}
      ), v AS (
        SELECT coalesce(sum(v.cap_bytes >> 20), 0) AS disk_mib,
          coalesce(sum(v.cap_bytes & 1048575), 0) AS disk_rest
        FROM volume v JOIN project p ON p.id = v.project_id AND p.deleted_at IS NULL
        WHERE p.organisation_id = ${org} AND v.deleted_at IS NULL
      )
      SELECT o.budget_cpu_millis, o.budget_memory_bytes, o.budget_disk_bytes,
        r.cpu, r.memory_mib, v.disk_mib, v.disk_rest
      FROM organisation o, r, v WHERE o.id = ${org} AND o.deleted_at IS NULL
    `,
  ).pipe(
    Rows.oneOption(BudgetRow),
    Effect.map(
      Option.map((row) => ({
        budget: {
          cpuMillis: row.budget_cpu_millis,
          memoryBytes: row.budget_memory_bytes,
          diskBytes: row.budget_disk_bytes,
        },
        cpu: BigInt(row.cpu),
        memory: BigInt(row.memory_mib) * MIB,
        disk: joinBytes(row.disk_mib, row.disk_rest),
      })),
    ),
  );

const refuseOver = (
  resource: "cpu" | "memory",
  requested: number,
  held: bigint,
  budget: number | null,
) => {
  if (budget === null) return Effect.void;
  const available = freeUnder(budget, held);
  return requested > available
    ? Effect.fail(BudgetExceeded.make({ resource, requested, available, budget }))
    : Effect.void;
};

/**
 * Fails with `BudgetExceeded` unless `org`'s budget fits `needs` alongside other counted units
 * (excluding `options.except`). When `options.from` is set, skips checks for resources that do not
 * grow so an over-budget organisation can still shrink or keep limits.
 */
const refuse = Effect.fn("BudgetUsage.refuse")(function* (
  org: Ids.OrgId,
  needs: Needs,
  options: { readonly except: Ids.UnitId | null; readonly from?: Needs | undefined },
) {
  const standing = yield* readStanding(org, options.except);
  if (Option.isNone(standing)) return yield* Effect.die(`organisation ${org} does not exist`);
  const { budget, cpu, memory } = standing.value;
  const { from } = options;
  if (from === undefined || needs.cpuMillis > from.cpuMillis) {
    yield* refuseOver("cpu", needs.cpuMillis, cpu, budget.cpuMillis);
  }
  if (from === undefined || needs.memoryBytes > from.memoryBytes) {
    yield* refuseOver("memory", needs.memoryBytes, memory, budget.memoryBytes);
  }
});

const needsOf = (limits: Catalog.UnitLimits): Needs => ({
  cpuMillis: limits.cpuMillis,
  memoryBytes: limits.memoryMiB * Bytes.MiB,
});

const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });

/** Admits `unitId` at `limits` inside the caller's transaction; when `from` is set, checks only growing resources. */
export const admitUnit = Effect.fn("BudgetUsage.admitUnit")(function* (
  unitId: Ids.UnitId,
  limits: Catalog.UnitLimits,
  from?: Catalog.UnitLimits,
) {
  const sql = yield* SqlClient.SqlClient;
  const found = yield* sql`
    SELECT p.organisation_id FROM unit u JOIN project p ON p.id = u.project_id
    WHERE u.id = ${unitId}
  `.pipe(Rows.oneOption(OrgRow));
  if (Option.isNone(found)) return yield* Effect.die(`unit ${unitId} does not exist`);
  yield* refuse(found.value.organisation_id, needsOf(limits), {
    except: unitId,
    from: from === undefined ? undefined : needsOf(from),
  });
});

const ActiveRow = Schema.Struct({ active: Schema.Int });

/** Admits growing limits for `unitId` if it is currently active; inactive units are admitted on next start. */
export const admitGrowth = Effect.fn("BudgetUsage.admitGrowth")(function* (
  unitId: Ids.UnitId,
  limits: Catalog.UnitLimits,
  from: Catalog.UnitLimits,
) {
  const sql = yield* SqlClient.SqlClient;
  const found = yield* sql`
    SELECT coalesce(observed_state IN ${sql.literal(ACTIVE_STATES)}, 0) AS active
    FROM unit WHERE id = ${unitId}
  `.pipe(Rows.oneOption(ActiveRow));
  if (Option.exists(found, (row) => row.active === 1)) yield* admitUnit(unitId, limits, from);
});

/** Admits standalone worker `needs` against `org`'s remaining budget. */
export const admitWork = (org: Ids.OrgId, needs: Needs) => refuse(org, needs, { except: null });

const HeldRow = Schema.Struct({
  id: Ids.UnitId,
  organisation_id: Ids.OrgId,
  cpu: Schema.Int,
  memory_mib: Schema.Int,
  active: Schema.Int,
  operation_id: Schema.NullOr(Ids.OperationId),
  since: Schema.Int,
});

interface Hold {
  readonly unitId: Ids.UnitId;
  readonly organisationId: Ids.OrgId;
  readonly cpuMillis: number;
  readonly memoryMiB: number;
  readonly active: boolean;
  readonly operationId: Ids.OperationId | null;
  readonly since: number;
}

export const holds = (org?: Ids.OrgId) =>
  SqlClient.SqlClient.use((sql) => sql`${heldUnits(sql, org)} ORDER BY u.id`).pipe(
    Rows.all(HeldRow),
    Effect.map(
      Arr.map((row): Hold => ({
        unitId: row.id,
        organisationId: row.organisation_id,
        cpuMillis: row.cpu,
        memoryMiB: row.memory_mib,
        active: row.active === 1,
        operationId: row.operation_id,
        since: row.since,
      })),
    ),
  );

const budgetHoldOf = (hold: Hold): Runtime.BudgetHold => ({
  unitId: hold.unitId,
  cpuMillis: hold.cpuMillis,
  memoryMiB: hold.memoryMiB,
  ownerOperationId: hold.operationId,
  users: hold.active ? [{ kind: "runtime" }] : [],
  updatedAt: DateTime.makeUnsafe(hold.since),
});

const leftOf = (budget: number | null, held: bigint) =>
  budget === null ? null : leftUnder(budget, held);

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const read: Shape["read"] = (principal, org) =>
    authorizer.read(
      principal,
      Effect.fn("BudgetUsage.read")(function* (viewer) {
        yield* viewer.require("config.read", { scope: Access.orgScope(org) });
        const standing = yield* readStanding(org, null).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.mapError(() => NotFound.make({ resource: org })),
        );
        const held = yield* holds(org);
        return {
          organisationId: org,
          budget: Access.budgetFromBytes(standing.budget),
          held: {
            cpuMillis: Number(standing.cpu),
            memoryMiB: ceilMiB(standing.memory),
            diskMiB: ceilMiB(standing.disk),
          },
          free: {
            cpuMillis: leftOf(standing.budget.cpuMillis, standing.cpu),
            memoryBytes: leftOf(standing.budget.memoryBytes, standing.memory),
            diskBytes: leftOf(standing.budget.diskBytes, standing.disk),
          },
          holds: Arr.map(held, budgetHoldOf),
        };
      }),
    );

  return BudgetUsage.of({ read });
});

export const layer = Layer.effect(BudgetUsage, make);
