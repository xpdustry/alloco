import { Bytes, type System } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { parseAmount } from "../ui/sliderStops.ts";
import { firstOf } from "../ui/valueRows.ts";

type BuildSettings = Omit<System.RevisedBuildSettings, "revision">;
type StartSettings = Omit<System.RevisedStartSettings, "revision">;

export const BuildDraft = Schema.Struct({
  cores: Schema.String,
  memoryGiB: Schema.String,
  diskGiB: Schema.String,
  timeoutMinutes: Schema.String,
});
export type BuildDraft = typeof BuildDraft.Type;

export const StartDraft = Schema.Struct({
  maxConcurrentStarts: Schema.String,
  readyTimeoutSeconds: Schema.String,
});
export type StartDraft = typeof StartDraft.Type;

export interface LimitField<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly unit: string;
  readonly min: number;
  readonly max: number;
  readonly stops: ReadonlyArray<number>;
  readonly whole?: boolean;
  readonly info?: string;
}

export const BUILD_FIELDS: ReadonlyArray<LimitField<keyof BuildDraft>> = [
  {
    key: "cores",
    label: "CPU",
    min: 1,
    max: 64,
    unit: "cores",
    stops: [1, 2, 4, 8, 16, 32, 64],
    info: "Counts against the organisation's budget while a build runs.",
  },
  {
    key: "memoryGiB",
    label: "Memory",
    min: 1,
    max: 128,
    unit: "GiB",
    stops: [1, 2, 4, 8, 16, 32, 64, 128],
  },
  {
    key: "diskGiB",
    label: "Disk",
    min: 2,
    max: 1024,
    unit: "GiB",
    stops: [2, 5, 10, 20, 50, 100, 250, 500, 1024],
    info: "Each project's build cache keeps about a quarter of it between builds.",
  },
  {
    key: "timeoutMinutes",
    label: "Timeout",
    min: 1,
    max: 120,
    unit: "min",
    stops: [1, 5, 10, 15, 30, 60, 90, 120],
    whole: true,
  },
];

export const START_FIELDS: ReadonlyArray<LimitField<keyof StartDraft>> = [
  {
    key: "maxConcurrentStarts",
    label: "Starts at once",
    min: 1,
    max: 64,
    unit: "starts",
    stops: [1, 2, 4, 8, 16, 32, 64],
    whole: true,
    info: "Manual starts skip the queue.",
  },
  {
    key: "readyTimeoutSeconds",
    label: "Ready timeout",
    min: 5,
    max: 3600,
    unit: "s",
    stops: [5, 15, 30, 60, 120, 300, 600, 1800, 3600],
    whole: true,
    info: "Unless a server's own readiness check says otherwise.",
  },
];

export const limitProblem = <K extends string>(
  text: string,
  { label, unit, min, max, whole = false }: LimitField<K>,
) => {
  const value = parseAmount(text);
  if (value === null) return `${label} must be a number.`;
  if (value < min || value > max) return `${label} must be between ${min} and ${max} ${unit}.`;
  return whole && !Number.isInteger(value) ? `${label} must be a whole number.` : null;
};

export const firstLimitProblem = <K extends string>(
  draft: Readonly<Record<K, string>>,
  fields: ReadonlyArray<LimitField<K>>,
) => firstOf(fields.map((field) => limitProblem(draft[field.key], field)));

const trimmed = (value: number) => `${Math.round(value * 1000) / 1000}`;

export const buildDraftOf = (settings: BuildSettings): BuildDraft => ({
  cores: trimmed(settings.cpuMillis / 1000),
  memoryGiB: trimmed(settings.memoryBytes / Bytes.GiB),
  diskGiB: trimmed(settings.diskBytes / Bytes.GiB),
  timeoutMinutes: `${settings.timeoutMinutes}`,
});

export const startDraftOf = (settings: StartSettings): StartDraft => ({
  maxConcurrentStarts: `${settings.maxConcurrentStarts}`,
  readyTimeoutSeconds: `${settings.readyTimeoutSeconds}`,
});

export const buildSettingsOf = (draft: BuildDraft, base: BuildSettings): BuildSettings => {
  const shown = buildDraftOf(base);
  const amount = (key: keyof BuildDraft, saved: number, size: number) =>
    Number(draft[key]) === Number(shown[key]) ? saved : Math.round(Number(draft[key]) * size);
  return {
    cpuMillis: amount("cores", base.cpuMillis, 1000),
    memoryBytes: amount("memoryGiB", base.memoryBytes, Bytes.GiB),
    diskBytes: amount("diskGiB", base.diskBytes, Bytes.GiB),
    timeoutMinutes: Number(draft.timeoutMinutes),
  };
};

export const startSettingsOf = (draft: StartDraft): StartSettings => ({
  maxConcurrentStarts: Number(draft.maxConcurrentStarts),
  readyTimeoutSeconds: Number(draft.readyTimeoutSeconds),
});
