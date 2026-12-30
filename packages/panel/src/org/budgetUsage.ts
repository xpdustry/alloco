import { type Access, Bytes, type Catalog, Ids, type Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";

import type { LiveReadings } from "../api/LiveReadings.ts";
import { isActive } from "../server/unitView.ts";

export const Resource = Schema.Literals(["cpu", "memory", "disk"]);
export type Resource = typeof Resource.Type;

export const RESOURCES: ReadonlyArray<Resource> = ["cpu", "memory", "disk"];

export const RESOURCE_WORD: Readonly<Record<Resource, string>> = {
  cpu: "CPU",
  memory: "Memory",
  disk: "Disk",
};

type Hold = Runtime.BudgetHold;
type Worker = Extract<Runtime.HoldUser, { readonly kind: "worker" }>;
type Readings = (typeof LiveReadings.success)["Type"];

export const Used = Schema.Struct({
  settled: Schema.NullOr(Schema.Finite),
  running: Schema.Array(Schema.Struct({ unitId: Ids.UnitId, runId: Schema.NullOr(Ids.RunId) })),
});
export type Used = typeof Used.Type;

const UNKNOWN: Used = { settled: null, running: [] };

export const usedNow = (resource: Resource, used: Used, readings: Readings | null) =>
  used.running.reduce<number | null>((total, { unitId, runId }) => {
    const sample = readings?.get(unitId);
    if (total === null || sample === undefined || sample.runId !== runId) return null;
    return total + (resource === "cpu" ? sample.cpuCores : sample.memoryBytes);
  }, used.settled);

const together = (parts: ReadonlyArray<Used>): Used => {
  const settled = sumKnown(parts, (part) => part.settled);
  return settled === null ? UNKNOWN : { settled, running: parts.flatMap(({ running }) => running) };
};

interface Figure {
  readonly used: Used;
  readonly active: number;
  readonly allocated: number;
  readonly complete: boolean;
}
export type Figures = Readonly<Record<Resource, Figure>>;

type Server = Catalog.FleetUnit;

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

const workersOf = ({ users }: Hold): ReadonlyArray<Worker> =>
  users.flatMap((user) => (user.kind === "worker" ? [user] : []));

const hasRuntimeUser = ({ users }: Hold) => users.some(({ kind }) => kind === "runtime");

export const figuresOf = (
  servers: ReadonlyArray<Server> | null,
  volumes: ReadonlyArray<VolumeInput> | null,
  holds: ReadonlyArray<Hold>,
): Figures => {
  const known = servers ?? [];
  const holdsOf = ({ id }: Server) => holds.filter(({ unitId }) => unitId === id);
  const compute = (
    heldBy: (hold: Hold) => number,
    limitOf: (limits: Server["limits"]) => number,
  ): Figure => {
    const held = (server: Server) => sum(holdsOf(server), heldBy);
    const stoppedYetHolding = known.some(
      (server) => !isActive(server) && holdsOf(server).length > 0,
    );
    return {
      used:
        servers === null || stoppedYetHolding
          ? UNKNOWN
          : {
              settled: 0,
              running: known
                .filter((server) => isActive(server))
                .map(({ id, runtime }) => ({ unitId: id, runId: runtime.runId })),
            },
      active: sum(known, held),
      allocated: sum(known, (server) => Math.max(limitOf(server.limits), held(server))),
      complete: servers !== null,
    };
  };
  const disk = sum(volumes ?? [], ({ capBytes }) => capBytes);
  return {
    cpu: compute(
      (hold) => hold.cpuMillis / 1000,
      (limits) => limits.cpuMillis / 1000,
    ),
    memory: compute(
      (hold) => hold.memoryMiB * Bytes.MiB,
      (limits) => limits.memoryMiB * Bytes.MiB,
    ),
    disk: {
      used:
        volumes === null
          ? UNKNOWN
          : { settled: sumKnown(volumes, ({ usedBytes }) => usedBytes), running: [] },
      active: disk,
      allocated: disk,
      complete: volumes !== null,
    },
  };
};

const scaled = (amount: number | null, by: number) => (amount === null ? null : amount * by);

const budgetIn = (budget: Access.Budget): Readonly<Record<Resource, number | null>> => ({
  cpu: scaled(budget.cpuMillis, 1 / 1000),
  memory: scaled(budget.memoryMiB, Bytes.MiB),
  disk: scaled(budget.diskMiB, Bytes.MiB),
});

const heldIn = (held: Runtime.OrganisationUsage["held"]): Readonly<Record<Resource, number>> => ({
  cpu: held.cpuMillis / 1000,
  memory: held.memoryMiB * Bytes.MiB,
  disk: held.diskMiB * Bytes.MiB,
});

const OPEN_END = 0.2;

export interface Segment {
  readonly id: string;
  readonly label: string;
  readonly figure: Figure;
  readonly other: boolean;
  readonly share: number;
}

export interface ResourceSummary {
  readonly held: number;
  readonly budget: number | null;
  readonly used: Used;
  readonly allocated: number;
  readonly allocatedComplete: boolean;
  readonly segments: ReadonlyArray<Segment>;
  readonly stopped: number;
  readonly stoppedShare: number;
  readonly mark: number | null;
  readonly over: boolean;
}

export const resourceSummaryOf = (
  resource: Resource,
  usage: Runtime.OrganisationUsage,
  parts: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly figures: Figures;
  }>,
  projectsRead: boolean,
): ResourceSummary => {
  const budget = budgetIn(usage.budget)[resource];
  const held = heldIn(usage.held)[resource];
  const figures = parts.map((part) => ({ ...part, figure: part.figures[resource] }));
  const attributed = sum(figures, ({ figure }) => figure.active);
  const rounding = resource === "cpu" ? 0.0005 : Bytes.MiB;
  const residual = held - attributed > rounding ? held - attributed : 0;
  const allocatedComplete = projectsRead && figures.every(({ figure }) => figure.complete);
  const allocated = Math.max(held, sum(figures, ({ figure }) => figure.allocated) + residual);
  const stopped = Math.max(0, allocated - held);
  const scale =
    budget === null
      ? Math.max((held + stopped) / (1 - OPEN_END), Number.EPSILON)
      : Math.max(budget, held + stopped, Number.EPSILON);
  return {
    held,
    budget,
    used:
      !projectsRead || residual > 0 ? UNKNOWN : together(figures.map(({ figure }) => figure.used)),
    allocated,
    allocatedComplete,
    segments: [
      ...figures
        .filter(({ figure }) => figure.active > 0)
        .toSorted((a, b) => b.figure.active - a.figure.active)
        .map(({ id, label, figure }) => ({
          id,
          label,
          figure,
          other: false,
          share: figure.active / scale,
        })),
      ...(residual > 0
        ? [
            {
              id: "other",
              label: allocatedComplete ? "Other holds" : "Unloaded projects and other holds",
              figure: { used: UNKNOWN, active: residual, allocated: residual, complete: true },
              other: true,
              share: residual / scale,
            },
          ]
        : []),
    ],
    stopped,
    stoppedShare: stopped / scale,
    mark: budget !== null && held + stopped > budget ? budget / scale : null,
    over: budget !== null && held > budget,
  };
};

export interface OperationHold {
  readonly key: string;
  readonly unitId: Ids.UnitId | null;
  readonly unitName: string | null;
  readonly cpuCores: number;
  readonly memoryBytes: number;
  readonly running: boolean;
  readonly reason: string;
}

const reasonOf = (hold: Hold) => {
  const workers = workersOf(hold);
  if (workers.length === 0)
    return hold.ownerOperationId === null ? "Held outside any server" : "Held by operation";
  const steps = workers.map(({ step }) => `step ${step + 1}`).join(", ");
  return hasRuntimeUser(hold)
    ? `Operation ${steps} is using this running server's hold`
    : `Operation ${steps} is using this server's hold`;
};

export const operationHoldsOf = (
  holds: ReadonlyArray<Hold>,
  unitNames: ReadonlyMap<string, string>,
): ReadonlyArray<OperationHold> =>
  holds.flatMap((hold, index) => {
    const { unitId, ownerOperationId } = hold;
    const running = workersOf(hold).length > 0;
    if (!running && unitId !== null && (ownerOperationId === null || hasRuntimeUser(hold)))
      return [];
    return [
      {
        key: `${unitId ?? ownerOperationId ?? "hold"}:${index}`,
        unitId,
        unitName: unitId === null ? null : (unitNames.get(unitId) ?? null),
        cpuCores: hold.cpuMillis / 1000,
        memoryBytes: hold.memoryMiB * Bytes.MiB,
        running,
        reason: reasonOf(hold),
      },
    ];
  });

export const amountOf = (resource: Resource, value: number) =>
  resource === "cpu" ? `${Number(value.toFixed(1))}` : Bytes.format(value);

export const usedText = (resource: Resource, used: number | null) =>
  used === null ? "Unknown" : amountOf(resource, used);

export const boundText = (resource: Resource, value: number, complete: boolean) =>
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

const LIST = new Intl.ListFormat("en", { type: "conjunction" });

export const unreadTitle = (unread: ReadonlyArray<Unread>) =>
  `Could not load ${LIST.format(
    (["projects", "servers", "volumes", "usage"] as const).flatMap((kind) => {
      const owners = unread.filter((each) => each.kind === kind).map(({ owner }) => owner);
      return owners.length === 0 ? [] : [UNREAD_WORDS[kind](owners)];
    }),
  )}`;
