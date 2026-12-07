import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { cores } from "../ui/Usage.tsx";

type Resource = "cpu" | "memory" | "disk";

export interface BudgetAxis {
  readonly resource: Resource;
  readonly word: string;
  readonly delta: number;
}

export interface BudgetDelta {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
}

export const budgetAxes = (delta: BudgetDelta): ReadonlyArray<BudgetAxis> => {
  const axes: ReadonlyArray<BudgetAxis> = [
    { resource: "cpu", word: "CPU", delta: delta.cpuMillis },
    { resource: "memory", word: "Memory", delta: delta.memoryBytes },
    { resource: "disk", word: "Disk", delta: delta.diskBytes },
  ];
  return axes.filter((axis) => axis.delta !== 0);
};

const amount = (resource: Resource, value: number) =>
  resource === "cpu" ? cores(value / 1000) : Bytes.format(value);

export const signed = (axis: BudgetAxis) =>
  `${axis.delta > 0 ? "+" : "-"}${amount(axis.resource, Math.abs(axis.delta))}`;

export interface Allocation {
  readonly scale: number;
  readonly held: number;
  readonly added: number;
  readonly addedFit: number;
  readonly addedOver: number;
  readonly freed: number;
  readonly budget: number | null;
  readonly over: boolean;
  readonly open: boolean;
}

const OPEN_ROOM = 1.5;

const HELD: Readonly<Record<Resource, (held: Schemas["Held"]) => number>> = {
  cpu: (held) => held.cpuMillis,
  memory: (held) => held.memoryMiB * Bytes.MiB,
  disk: (held) => held.diskMiB * Bytes.MiB,
};

const FREE: Readonly<Record<Resource, (free: Schemas["Free"]) => number | null>> = {
  cpu: (free) => free.cpuMillis,
  memory: (free) => free.memoryBytes,
  disk: (free) => free.diskBytes,
};

export const allocationOf = (
  axis: BudgetAxis,
  usage: Pick<Schemas["OrganisationUsage"], "held" | "free">,
): Allocation => {
  const heldNow = HELD[axis.resource](usage.held);
  const free = FREE[axis.resource](usage.free);
  const added = Math.max(0, axis.delta);
  const freed = Math.min(heldNow, Math.max(0, -axis.delta));
  const held = heldNow - freed;
  const total = heldNow + added;
  if (free === null) {
    return {
      scale: Math.max(total * OPEN_ROOM, 1),
      held,
      added,
      addedFit: added,
      addedOver: 0,
      freed,
      budget: null,
      over: false,
      open: true,
    };
  }
  const budget = heldNow + free;
  const addedFit = Math.min(added, Math.max(0, free));
  return {
    scale: Math.max(budget, total, 1),
    held,
    added,
    addedFit,
    addedOver: added - addedFit,
    freed,
    budget,
    over: axis.delta > free,
    open: false,
  };
};

export const allocationWords = (axis: BudgetAxis, allocation: Allocation) => {
  const after = amount(axis.resource, allocation.held + allocation.added);
  return allocation.budget === null
    ? `New total: ${after} (no limit)`
    : `New total: ${after} / ${amount(axis.resource, allocation.budget)}`;
};
