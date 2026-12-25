import { Bytes, type Runtime } from "@alloco/contract";

type Usage = Pick<Runtime.OrganisationUsage, "budget" | "free">;
type Resource = "cpuMillis" | "memoryMiB" | "diskMiB";

const CORES = 1000;
const MIB_PER_GIB = Bytes.GiB / Bytes.MiB;

const FREE = {
  cpuMillis: { key: "cpuMillis", perUnit: CORES, scale: CORES },
  memoryMiB: { key: "memoryBytes", perUnit: Bytes.GiB, scale: MIB_PER_GIB },
  diskMiB: { key: "diskBytes", perUnit: Bytes.GiB, scale: MIB_PER_GIB },
} as const satisfies Record<
  Resource,
  { readonly key: keyof Usage["free"]; readonly perUnit: number; readonly scale: number }
>;

/** What the budget leaves, in cores or GiB, with what is already held given back. */
export const freeIn = (usage: Usage | null, resource: Resource, own = 0): number | null => {
  const { key, perUnit } = FREE[resource];
  const free = usage?.free[key] ?? null;
  return free === null ? null : Math.max(0, free + own) / perUnit;
};

export const ceilingIn = (usage: Usage | null, resource: Resource): number | null => {
  const budget = usage?.budget[resource] ?? null;
  return budget === null ? null : budget / FREE[resource].scale;
};
