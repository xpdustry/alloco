/** Builds organisation budget views from GET /v1/orgs/{o}/usage. Unread lists remain undefined (never coerced to zero), and unattributed holds appear as an explicit residual segment. */
import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

export type Resource = "cpu" | "memory" | "disk";
export const RESOURCES: ReadonlyArray<Resource> = ["cpu", "memory", "disk"];

export type BudgetHold = Schemas["BudgetHold"];
export type WorkerUser = Extract<Schemas["HoldUser"], { readonly kind: "worker" }>;
export type OrgUsage = Schemas["OrganisationUsage"];

export interface Fig {
  readonly used: number | null;
  readonly active: number;
  readonly allocated: number;
  readonly complete: boolean;
}
export type Figs = Readonly<Record<Resource, Fig>>;

export interface ServerInput {
  readonly id: string;
  readonly limits: Pick<Schemas["UnitLimits"], "cpuMillis" | "memoryMiB">;
  readonly running: boolean;
  readonly sample: Pick<Schemas["MetricSample"], "cpuCores" | "memoryBytes"> | undefined;
}

export interface VolumeInput {
  readonly capBytes: number;
  readonly usedBytes: number | undefined;
}

const sum = <T>(items: ReadonlyArray<T>, pick: (item: T) => number) =>
  items.reduce((total, item) => total + pick(item), 0);

const sumKnown = <T>(items: ReadonlyArray<T>, pick: (item: T) => number | null | undefined) =>
  items.reduce<number | null>((total, item) => {
    const value = pick(item);
    return total === null || value === null || value === undefined ? null : total + value;
  }, 0);

const workersOf = (holds: ReadonlyArray<BudgetHold>): ReadonlyArray<WorkerUser> =>
  holds.flatMap((hold) => hold.users.flatMap((user) => (user.kind === "worker" ? [user] : [])));

const hasRuntimeUser = (holds: ReadonlyArray<BudgetHold>) =>
  holds.some((hold) => hold.users.some((user) => user.kind === "runtime"));

export const holdsByUnit = (
  holds: ReadonlyArray<BudgetHold>,
): ReadonlyMap<string, ReadonlyArray<BudgetHold>> => {
  const byUnit = new Map<string, Array<BudgetHold>>();
  for (const hold of holds) {
    if (hold.unitId === null) continue;
    const list = byUnit.get(hold.unitId);
    if (list === undefined) byUnit.set(hold.unitId, [hold]);
    else list.push(hold);
  }
  return byUnit;
};

export const figsFromUsage = (
  servers: ReadonlyArray<ServerInput> | undefined,
  volumes: ReadonlyArray<VolumeInput> | undefined,
  byUnit: ReadonlyMap<string, ReadonlyArray<BudgetHold>> | undefined,
): Figs => {
  const known = servers ?? [];
  const computeRead = servers !== undefined && byUnit !== undefined;
  const serverHolds = (server: ServerInput) => byUnit?.get(server.id) ?? [];
  const cpuHeld = (server: ServerInput) =>
    sum(serverHolds(server), (hold) => hold.cpuMillis) / 1000;
  const memHeld = (server: ServerInput) =>
    sum(serverHolds(server), (hold) => hold.memoryMiB) * Bytes.MiB;
  const cpuUsed = (server: ServerInput): number | null => {
    const holds = serverHolds(server);
    if (server.running) return server.sample?.cpuCores ?? null;
    return holds.length > 0 ? null : 0;
  };
  const memUsed = (server: ServerInput): number | null => {
    const holds = serverHolds(server);
    if (server.running) return server.sample?.memoryBytes ?? null;
    return holds.length > 0 ? null : 0;
  };
  const disk = sum(volumes ?? [], (volume) => volume.capBytes);
  return {
    cpu: {
      used: computeRead ? sumKnown(known, cpuUsed) : null,
      active: computeRead ? sum(known, cpuHeld) : 0,
      allocated: sum(known, (server) => Math.max(server.limits.cpuMillis / 1000, cpuHeld(server))),
      complete: computeRead,
    },
    memory: {
      used: computeRead ? sumKnown(known, memUsed) : null,
      active: computeRead ? sum(known, memHeld) : 0,
      allocated: sum(known, (server) =>
        Math.max(server.limits.memoryMiB * Bytes.MiB, memHeld(server)),
      ),
      complete: computeRead,
    },
    disk: {
      used: volumes === undefined ? null : sumKnown(volumes, (volume) => volume.usedBytes),
      active: disk,
      allocated: disk,
      complete: volumes !== undefined,
    },
  };
};

const scaled = (amount: number | null, by: number) => (amount === null ? null : amount * by);

const budgetIn = (budget: Schemas["Budget"]): Readonly<Record<Resource, number | null>> => ({
  cpu: scaled(budget.cpuMillis, 1 / 1000),
  memory: scaled(budget.memoryMiB, Bytes.MiB),
  disk: scaled(budget.diskMiB, Bytes.MiB),
});

const heldIn = (held: Schemas["Held"]): Readonly<Record<Resource, number>> => ({
  cpu: held.cpuMillis / 1000,
  memory: held.memoryMiB * Bytes.MiB,
  disk: held.diskMiB * Bytes.MiB,
});

const OPEN_END = 0.2;

export interface Segment {
  readonly id: string;
  readonly label: string;
  readonly fig: Fig;
  readonly other: boolean;
  readonly active: number;
  readonly fill: number;
}

export interface Bar {
  readonly segments: ReadonlyArray<Segment>;
  readonly stopped: number;
  readonly kept: number;
  readonly mark: number | null;
  readonly open: boolean;
  readonly over: boolean;
}

export interface ResourceSummary {
  readonly held: number;
  readonly budget: number | null;
  readonly used: number | null;
  readonly allocated: number;
  readonly allocatedComplete: boolean;
  readonly bar: Bar;
}

/** Combines authoritative node held/budget totals with per-project breakdowns, adding a residual segment for any unattributed hold. */
export const resourceSummaryOf = (
  resource: Resource,
  usage: OrgUsage,
  parts: ReadonlyArray<{ readonly id: string; readonly label: string; readonly fig: Fig }>,
  projectsRead = true,
): ResourceSummary => {
  const budget = budgetIn(usage.budget)[resource];
  const held = heldIn(usage.held)[resource];
  const attributedActive = sum(parts, (part) => part.fig.active);
  // Ignore rounding slack (< 0.001 cores or < 1 MiB) from server-side ceilMiB to avoid phantom slivers.
  const slack = resource === "cpu" ? 0.0005 : Bytes.MiB;
  const residual = held - attributedActive > slack ? held - attributedActive : 0;
  const allocatedComplete = projectsRead && parts.every((part) => part.fig.complete);
  const rawAllocated = sum(parts, (part) => part.fig.allocated) + residual;
  const allocated = Math.max(held, rawAllocated);
  const stopped = Math.max(0, allocated - held);
  const used = !projectsRead || residual > 0 ? null : sumKnown(parts, (part) => part.fig.used);
  const scale =
    budget === null
      ? Math.max((held + stopped) / (1 - OPEN_END), Number.EPSILON)
      : Math.max(budget, held + stopped, Number.EPSILON);
  const projectSegments: ReadonlyArray<Segment> = parts
    .filter((part) => part.fig.active > 0)
    .toSorted((a, b) => b.fig.active - a.fig.active)
    .map((part) => ({
      id: part.id,
      label: part.label,
      fig: part.fig,
      other: false,
      active: part.fig.active / scale,
      fill: Math.min(1, (part.fig.used ?? 0) / part.fig.active),
    }));
  const residualLabel = allocatedComplete ? "Other holds" : "Unloaded projects and other holds";
  const residualSegment: ReadonlyArray<Segment> =
    residual > 0
      ? [
          {
            id: "__other__",
            label: residualLabel,
            fig: { used: null, active: residual, allocated: residual, complete: true },
            other: true,
            active: residual / scale,
            fill: 0,
          },
        ]
      : [];
  return {
    held,
    budget,
    used,
    allocated,
    allocatedComplete,
    bar: {
      segments: [...projectSegments, ...residualSegment],
      stopped: stopped / scale,
      kept: stopped,
      mark: budget !== null && held + stopped > budget ? budget / scale : null,
      open: budget === null,
      over: budget !== null && held > budget,
    },
  };
};

export interface SpecialHold {
  readonly key: string;
  readonly unitId: string | null;
  readonly unitName: string | null;
  readonly cpuCores: number;
  readonly memoryBytes: number;
  readonly ownerOperationId: string | null;
  readonly workers: ReadonlyArray<WorkerUser>;
  readonly reason: string;
}

const reasonOf = (
  hold: BudgetHold,
  workers: ReadonlyArray<WorkerUser>,
  runtime: boolean,
): string => {
  if (workers.length > 0) {
    const steps = workers.map((worker) => `step ${worker.step + 1}`).join(", ");
    return runtime
      ? `Operation ${steps} is using this running server's hold`
      : `Operation ${steps} is using this server's hold`;
  }
  if (hold.ownerOperationId !== null) return "Held by operation";
  return "Held outside any server";
};

export const specialHoldsOf = (
  holds: ReadonlyArray<BudgetHold>,
  unitNames: ReadonlyMap<string, string>,
): ReadonlyArray<SpecialHold> =>
  holds.flatMap((hold, index) => {
    const workers = workersOf([hold]);
    const runtime = hasRuntimeUser([hold]);
    const special =
      workers.length > 0 || hold.unitId === null || (hold.ownerOperationId !== null && !runtime);
    if (!special) return [];
    return [
      {
        key: hold.unitId ?? hold.ownerOperationId ?? `hold-${index}`,
        unitId: hold.unitId,
        unitName: hold.unitId === null ? null : (unitNames.get(hold.unitId) ?? null),
        cpuCores: hold.cpuMillis / 1000,
        memoryBytes: hold.memoryMiB * Bytes.MiB,
        ownerOperationId: hold.ownerOperationId,
        workers,
        reason: reasonOf(hold, workers, runtime),
      },
    ];
  });

export const serverHoldMeta = (holds: ReadonlyArray<BudgetHold>) => ({
  workers: workersOf(holds),
  heldByOperation: holds.some((hold) => hold.ownerOperationId !== null) && !hasRuntimeUser(holds),
});

export type SortKey = "memory" | "cpu" | "disk" | "kept" | "name";

export const SORTS: ReadonlyArray<{ readonly value: SortKey; readonly label: string }> = [
  { value: "memory", label: "Memory active" },
  { value: "cpu", label: "CPU active" },
  { value: "disk", label: "Disk" },
  { value: "kept", label: "Stopped allocation" },
  { value: "name", label: "Name" },
];

const weightOf = (key: Exclude<SortKey, "name">, figs: Figs) =>
  key === "kept" ? figs.memory.allocated - figs.memory.active : figs[key].active;

export const sortRows = <T extends { readonly name: string; readonly figs: Figs }>(
  rows: ReadonlyArray<T>,
  key: SortKey,
): ReadonlyArray<T> =>
  rows.toSorted(
    (a, b) =>
      (key === "name" ? 0 : weightOf(key, b.figs) - weightOf(key, a.figs)) ||
      a.name.localeCompare(b.name),
  );

export const amountOf = (resource: Resource, value: number) =>
  resource === "cpu" ? `${Number(value.toFixed(1))}` : Bytes.format(value);

export const usedOf = (resource: Resource, used: number | null) =>
  used === null ? "Unknown" : amountOf(resource, used);

export const boundOf = (resource: Resource, value: number, complete: boolean) =>
  `${complete ? "" : "≥ "}${amountOf(resource, value)}`;

export const amountWithUnit = (resource: Resource, value: number) =>
  resource === "cpu"
    ? `${amountOf("cpu", value)} CPU${value === 1 ? "" : "s"}`
    : amountOf(resource, value);

export interface Unread {
  readonly kind: "projects" | "servers" | "volumes" | "usage";
  readonly owner: string;
}

const UNREAD_WORDS: Readonly<Record<Unread["kind"], (owners: ReadonlyArray<string>) => string>> = {
  projects: () => "organisation projects",
  servers: (owners) =>
    owners.length === 1 ? `servers for ${owners[0]}` : `servers for ${owners.length} projects`,
  volumes: (owners) =>
    owners.length === 1 ? `volumes for ${owners[0]}` : `volumes for ${owners.length} projects`,
  usage: (owners) =>
    owners.length === 1 ? `usage for volume ${owners[0]}` : `usage for ${owners.length} volumes`,
};

export const unreadTitle = (unread: ReadonlyArray<Unread>) => {
  const phrases = (["projects", "servers", "volumes", "usage"] as const).flatMap((kind) => {
    const owners = unread.filter((each) => each.kind === kind).map((each) => each.owner);
    return owners.length === 0 ? [] : [UNREAD_WORDS[kind](owners)];
  });
  const last = phrases.pop();
  return `Could not load ${phrases.length === 0 ? last : `${phrases.join(", ")} and ${last}`}`;
};
