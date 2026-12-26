import { Bytes, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { type Check, coresOf } from "./HostChecks.ts";

export interface OrganisationBudgets {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
  readonly unlimited: { readonly cpu: number; readonly memory: number; readonly disk: number };
  readonly capped?: Check["organisations"];
}

interface HostCapacity {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
}

interface BudgetDimension {
  readonly over: boolean;
  readonly overText: string;
  readonly summary: string;
  readonly unlimited: number;
}

const plusUnlimited = (text: string, unlimited: number) =>
  unlimited === 0 ? text : `${text} plus ${unlimited} unlimited`;

const budgetDimensions = (
  budgets: OrganisationBudgets,
  capacity: HostCapacity,
): ReadonlyArray<BudgetDimension> => {
  const dimensions: Array<BudgetDimension> = [];
  const { unlimited } = budgets;
  if (capacity.cpuMillis > 0) {
    const [budget, host] = [coresOf(budgets.cpuMillis), coresOf(capacity.cpuMillis)];
    dimensions.push({
      over: budgets.cpuMillis > capacity.cpuMillis,
      overText: `CPU budgets add up to ${budget} cores, ${coresOf(budgets.cpuMillis - capacity.cpuMillis)} more than the host has`,
      summary: plusUnlimited(`${budget} of ${host} cores`, unlimited.cpu),
      unlimited: unlimited.cpu,
    });
  }
  if (capacity.memoryBytes > 0) {
    const [budget, host] = [Bytes.format(budgets.memoryBytes), Bytes.format(capacity.memoryBytes)];
    dimensions.push({
      over: budgets.memoryBytes > capacity.memoryBytes,
      overText: `Memory budgets add up to ${budget}, ${Bytes.format(budgets.memoryBytes - capacity.memoryBytes)} more than the host has`,
      summary: plusUnlimited(`${budget} of ${host} memory`, unlimited.memory),
      unlimited: unlimited.memory,
    });
  }
  if (capacity.diskBytes > 0) {
    const [budget, host] = [Bytes.format(budgets.diskBytes), Bytes.format(capacity.diskBytes)];
    dimensions.push({
      over: budgets.diskBytes > capacity.diskBytes,
      overText: `Disk budgets add up to ${budget}, ${Bytes.format(budgets.diskBytes - capacity.diskBytes)} more than the host has`,
      summary: plusUnlimited(`${budget} of ${host} disk`, unlimited.disk),
      unlimited: unlimited.disk,
    });
  }
  return dimensions;
};

/**
 * Whether live organisations' configured budgets fit inside physical host CPU, memory and
 * volumes-filesystem disk. Overcommitting is allowed and surfaces as an advisory report rather
 * than blocking starts.
 */
export const organisationBudgets = (
  budgets: OrganisationBudgets,
  capacity: HostCapacity,
): Check => {
  const base = { id: "organisation-budgets", title: "Organisation budgets" };
  const dimensions = budgetDimensions(budgets, capacity);
  if (dimensions.length === 0) {
    return {
      ...base,
      status: "report",
      title: "The host's size is unknown",
      found: "the engine and host did not report physical CPU, memory or disk capacity",
      effect: "Alloco cannot tell whether organisation budgets exceed physical host capacity.",
      fix: [{ text: "Check that containerd answers and that the volumes directory exists." }],
    };
  }
  const over = Arr.filter(dimensions, (dimension) => dimension.over);
  if (over.length > 0) {
    return {
      ...base,
      status: "report",
      title: "Budgets add up to more than the host has",
      found: Arr.join(
        Arr.map(over, (dimension) => dimension.overText),
        ". ",
      ),
      effect:
        "Servers across organisations can start past what the host physically has, risking CPU contention, OOM kills, or a full disk.",
      organisations: budgets.capped ?? [],
      fix: [
        {
          text: "Lower organisation budgets so their total fits within the host, or leave them overcommitted if you rely on workloads not peaking together.",
        },
      ],
    };
  }
  const open = Arr.some(dimensions, (dimension) => dimension.unlimited > 0);
  return {
    ...base,
    status: "pass",
    found: `Organisation budgets (${Arr.join(
      Arr.map(dimensions, (dimension) => dimension.summary),
      ", ",
    )}) fit within host capacity`,
    effect: open
      ? "Capped organisations together cannot reserve more than the host physically has; unlimited ones are bounded only by their servers' own limits."
      : "Organisations together cannot reserve more than the host physically has.",
    fix: null,
  };
};

const BudgetTotalRow = Schema.Struct({
  cpu_millis: Schema.Finite,
  memory_bytes: Schema.Finite,
  disk_bytes: Schema.Finite,
  unlimited_cpu: Schema.Int,
  unlimited_memory: Schema.Int,
  unlimited_disk: Schema.Int,
  capped: Schema.fromJsonString(
    Schema.Array(Schema.Struct({ id: Ids.OrgId, name: Schema.String })),
  ),
});

export const readBudgets = ReadSql.use(
  (sql) => sql`
    SELECT
      total(budget_cpu_millis) AS cpu_millis,
      total(budget_memory_bytes) AS memory_bytes,
      total(budget_disk_bytes) AS disk_bytes,
      count(*) - count(budget_cpu_millis) AS unlimited_cpu,
      count(*) - count(budget_memory_bytes) AS unlimited_memory,
      count(*) - count(budget_disk_bytes) AS unlimited_disk,
      json_group_array(json_object('id', id, 'name', name) ORDER BY name, id) FILTER (
        WHERE coalesce(budget_cpu_millis, budget_memory_bytes, budget_disk_bytes) IS NOT NULL
      ) AS capped
    FROM organisation
    WHERE deleted_at IS NULL
  `,
).pipe(
  Rows.one(BudgetTotalRow),
  Effect.map((totals): OrganisationBudgets => ({
    cpuMillis: totals.cpu_millis,
    memoryBytes: totals.memory_bytes,
    diskBytes: totals.disk_bytes,
    unlimited: {
      cpu: totals.unlimited_cpu,
      memory: totals.unlimited_memory,
      disk: totals.unlimited_disk,
    },
    capped: totals.capped,
  })),
);
