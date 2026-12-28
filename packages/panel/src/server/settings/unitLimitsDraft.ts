import { Bytes, Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { wholeIn } from "./unitProcessDraft.ts";

const MIB_PER_GIB = Bytes.GiB / Bytes.MiB;

export const LimitsDraft = Schema.Struct({
  cores: Schema.String,
  memoryGiB: Schema.String,
  processes: Schema.String,
});
export type LimitsDraft = typeof LimitsDraft.Type;

export const LIMITS_WORDS: { readonly [Field in keyof LimitsDraft]: string } = {
  cores: "CPU",
  memoryGiB: "memory",
  processes: "processes",
};

export const amountIn = (text: string) => {
  const amount = Number(text);
  return text.trim() !== "" && Number.isFinite(amount) && amount >= 0 ? amount : null;
};

const amountText = (amount: number) => String(Number(amount.toFixed(3)));

export const limitsDraftOf = (limits: Catalog.UnitLimits): LimitsDraft => ({
  cores: amountText(limits.cpuMillis / 1000),
  memoryGiB: amountText(limits.memoryMiB / MIB_PER_GIB),
  processes: String(limits.pidsLimit),
});

const scaled = (text: string, scale: number, bounds: { min: number; max: number }) => {
  const amount = amountIn(text);
  if (amount === null) return null;
  const stored = Math.round(amount * scale);
  return stored >= bounds.min && stored <= bounds.max ? stored : null;
};

export const limitsIn = (draft: LimitsDraft, saved: Catalog.UnitLimits) => {
  const read = limitsDraftOf(saved);
  const { cpuMillis, memoryMiB, pidsLimit } = Catalog.LIMIT_BOUNDS;
  return {
    cpuMillis: draft.cores === read.cores ? saved.cpuMillis : scaled(draft.cores, 1000, cpuMillis),
    memoryMiB:
      draft.memoryGiB === read.memoryGiB
        ? saved.memoryMiB
        : scaled(draft.memoryGiB, MIB_PER_GIB, memoryMiB),
    pidsLimit: wholeIn(draft.processes, pidsLimit.min, pidsLimit.max),
  };
};
