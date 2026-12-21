import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import {
  CPU_STOPS,
  DISK_STOPS,
  MEMORY_STOPS,
  parseAmount,
  shownAmount,
} from "../ui/sliderStops.ts";

type Budget = Schemas["Budget"];
export type BudgetKey = keyof Budget;

export type BudgetDraft = Readonly<Record<BudgetKey, string | null>>;

const MIB_PER_GIB = Bytes.GiB / Bytes.MiB;

const PER_UNIT: Readonly<Record<BudgetKey, number>> = {
  cpuMillis: 1000,
  memoryMiB: MIB_PER_GIB,
  diskMiB: MIB_PER_GIB,
};

/** Short enough to read in its field: 250000 MiB is 244.14 GiB. `storedIn` keeps what it stands for. */
const shownIn = (budget: Budget, key: BudgetKey) => {
  const stored = budget[key];
  if (stored === null) return null;
  const amount = stored / PER_UNIT[key];
  return String(Number(amount.toFixed(key === "cpuMillis" || amount < 10 ? 3 : 2)));
};

/** Caps field values so byte counts derived from MiB stay within Number.MAX_SAFE_INTEGER. */
const MAX_STORED: Readonly<Record<BudgetKey, number>> = {
  cpuMillis: Number.MAX_SAFE_INTEGER,
  memoryMiB: Bytes.MAX_MIB,
  diskMiB: Bytes.MAX_MIB,
};

const storedAmount = (typed: string, key: BudgetKey) => {
  const amount = parseAmount(typed);
  if (amount === null) return null;
  const stored = Math.round(amount * PER_UNIT[key]);
  return Number.isSafeInteger(stored) && stored <= MAX_STORED[key] ? stored : null;
};

const storedIn = (draft: BudgetDraft, key: BudgetKey, saved: Budget | undefined) => {
  const typed = draft[key];
  if (saved !== undefined && typed === shownIn(saved, key)) return saved[key];
  return typed === null ? null : (storedAmount(typed, key) ?? undefined);
};

export const draftOf = (budget: Budget): BudgetDraft => ({
  cpuMillis: shownIn(budget, "cpuMillis"),
  memoryMiB: shownIn(budget, "memoryMiB"),
  diskMiB: shownIn(budget, "diskMiB"),
});

/** An amount left as `saved` shows it stays exactly what was saved. */
export const budgetOf = (draft: BudgetDraft, saved?: Budget): Budget | null => {
  const cpuMillis = storedIn(draft, "cpuMillis", saved);
  const memoryMiB = storedIn(draft, "memoryMiB", saved);
  const diskMiB = storedIn(draft, "diskMiB", saved);
  return cpuMillis === undefined || memoryMiB === undefined || diskMiB === undefined
    ? null
    : { cpuMillis, memoryMiB, diskMiB };
};

export const budgetFieldError = (typed: string | null, key: BudgetKey) => {
  if (typed === null) return null;
  if (parseAmount(typed) === null) return "Enter 0 or more, or switch to Unlimited.";
  return storedAmount(typed, key) === null ? "Value is too large. Use Unlimited instead." : null;
};

export const UNLIMITED_DRAFT: BudgetDraft = { cpuMillis: null, memoryMiB: null, diskMiB: null };

export const isUnlimited = (draft: BudgetDraft) =>
  Object.values(draft).every((value) => value === null);

interface BudgetField {
  readonly key: BudgetKey;
  readonly label: string;
  readonly unit: string;
  readonly stops: ReadonlyArray<number>;
}

export const BUDGET_FIELDS: ReadonlyArray<BudgetField> = [
  { key: "cpuMillis", label: "CPU", unit: "cores", stops: CPU_STOPS },
  { key: "memoryMiB", label: "Memory", unit: "GiB", stops: MEMORY_STOPS },
  { key: "diskMiB", label: "Disk", unit: "GiB", stops: DISK_STOPS },
];

export const STARTING_DRAFT: Readonly<Record<BudgetKey, string>> = {
  cpuMillis: "4",
  memoryMiB: "8",
  diskMiB: "100",
};

export const budgetWords = (budget: Budget, key: BudgetKey) => {
  const shown = shownIn(budget, key);
  if (shown === null) return "Unlimited";
  const field = BUDGET_FIELDS.find((each) => each.key === key);
  const unit = field?.unit === "cores" && shown === "1" ? "core" : (field?.unit ?? "");
  return `${shown} ${unit}`.trim();
};

const FREE: Readonly<
  Record<BudgetKey, { readonly key: keyof Schemas["Free"]; readonly perUnit: number }>
> = {
  cpuMillis: { key: "cpuMillis", perUnit: 1000 },
  memoryMiB: { key: "memoryBytes", perUnit: Bytes.GiB },
  diskMiB: { key: "diskBytes", perUnit: Bytes.GiB },
};

export const freeIn = (
  usage: Pick<Schemas["OrganisationUsage"], "free"> | undefined,
  key: BudgetKey,
  own = 0,
): number | null | undefined => {
  if (usage === undefined) return undefined;
  const { key: field, perUnit } = FREE[key];
  const free = usage.free[field];
  return free === null ? null : Math.max(0, free + own) / perUnit;
};

export const ceilingIn = (
  usage: Pick<Schemas["OrganisationUsage"], "budget"> | undefined,
  key: BudgetKey,
): number | null => {
  const budget = usage?.budget[key];
  return budget === null || budget === undefined ? null : budget / PER_UNIT[key];
};

export interface LimitsDraft {
  readonly cores: string;
  readonly memoryGiB: string;
}

export const limitsDraftOf = (limits: {
  readonly cpuMillis: number;
  readonly memoryMiB: number;
}): LimitsDraft => ({
  cores: shownAmount(limits.cpuMillis / 1000),
  memoryGiB: shownAmount(limits.memoryMiB / MIB_PER_GIB),
});

export const limitsOf = (draft: LimitsDraft) => ({
  cpuMillis: Math.round(Number(draft.cores) * 1000),
  memoryMiB: Math.round(Number(draft.memoryGiB) * MIB_PER_GIB),
});
