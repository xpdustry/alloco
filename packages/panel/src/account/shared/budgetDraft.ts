import { type Access, Bytes } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { parseAmount } from "../../ui/sliderStops.ts";

type Budget = Pick<Access.Budget, "cpuMillis" | "memoryMiB" | "diskMiB">;
export type BudgetKey = keyof Budget;

const Amount = Schema.NullOr(Schema.String);

export const BudgetDraft = Schema.Struct({ cpuMillis: Amount, memoryMiB: Amount, diskMiB: Amount });
export type BudgetDraft = typeof BudgetDraft.Type;

const MIB_PER_GIB = Bytes.GiB / Bytes.MiB;

const PER_UNIT: Readonly<Record<BudgetKey, number>> = {
  cpuMillis: 1000,
  memoryMiB: MIB_PER_GIB,
  diskMiB: MIB_PER_GIB,
};

const MAX_STORED: Readonly<Record<BudgetKey, number>> = {
  cpuMillis: Number.MAX_SAFE_INTEGER,
  memoryMiB: Bytes.MAX_MIB,
  diskMiB: Bytes.MAX_MIB,
};

const shownIn = (budget: Budget, key: BudgetKey) => {
  const stored = budget[key];
  if (stored === null) return null;
  const amount = stored / PER_UNIT[key];
  return `${Number(amount.toFixed(key === "cpuMillis" || amount < 10 ? 3 : 2))}`;
};

const storedAmount = (typed: string, key: BudgetKey) => {
  const amount = parseAmount(typed);
  if (amount === null) return null;
  const stored = Math.round(amount * PER_UNIT[key]);
  return Number.isSafeInteger(stored) && stored <= MAX_STORED[key] ? stored : null;
};

export const draftOf = (budget: Budget): BudgetDraft => ({
  cpuMillis: shownIn(budget, "cpuMillis"),
  memoryMiB: shownIn(budget, "memoryMiB"),
  diskMiB: shownIn(budget, "diskMiB"),
});

export const budgetOf = (draft: BudgetDraft, saved?: Budget): Budget | null => {
  const storedIn = (key: BudgetKey) => {
    const typed = draft[key];
    if (saved !== undefined && typed === shownIn(saved, key)) return saved[key];
    return typed === null ? null : (storedAmount(typed, key) ?? undefined);
  };
  const cpuMillis = storedIn("cpuMillis");
  const memoryMiB = storedIn("memoryMiB");
  const diskMiB = storedIn("diskMiB");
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

export const STARTING_AMOUNTS: Readonly<Record<BudgetKey, string>> = {
  cpuMillis: "4",
  memoryMiB: "8",
  diskMiB: "100",
};

export const BUDGET_FIELDS: ReadonlyArray<{
  readonly key: BudgetKey;
  readonly label: string;
  readonly unit: string;
  readonly stops: ReadonlyArray<number>;
}> = [
  { key: "cpuMillis", label: "CPU", unit: "cores", stops: [0.25, 0.5, 1, 2, 4, 8, 16, 32] },
  { key: "memoryMiB", label: "Memory", unit: "GiB", stops: [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64] },
  { key: "diskMiB", label: "Disk", unit: "GiB", stops: [1, 2, 5, 10, 20, 50, 100, 250, 500] },
];

export const budgetText = (budget: Budget, key: BudgetKey) => {
  const stored = budget[key];
  if (stored === null) return "Unlimited";
  if (key !== "cpuMillis") return Bytes.format(stored * Bytes.MiB);
  const cores = shownIn(budget, key);
  return `${cores} ${cores === "1" ? "core" : "cores"}`;
};
