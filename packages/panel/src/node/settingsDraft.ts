import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

type BuildSettings = Omit<Schemas["RevisedBuildSettings"], "revision">;
type StartSettings = Omit<Schemas["RevisedStartSettings"], "revision">;

export type BuildDraft = {
  readonly cores: string;
  readonly memoryGiB: string;
  readonly diskGiB: string;
  readonly timeoutMinutes: string;
};

export type StartDraft = {
  readonly maxConcurrentStarts: string;
  readonly readyTimeoutSeconds: string;
};

const trimmed = (value: number) => String(Math.round(value * 1000) / 1000);

export const buildDraftOf = (settings: BuildSettings): BuildDraft => ({
  cores: trimmed(settings.cpuMillis / 1000),
  memoryGiB: trimmed(settings.memoryBytes / Bytes.GiB),
  diskGiB: trimmed(settings.diskBytes / Bytes.GiB),
  timeoutMinutes: String(settings.timeoutMinutes),
});

export const startDraftOf = (settings: StartSettings): StartDraft => ({
  maxConcurrentStarts: String(settings.maxConcurrentStarts),
  readyTimeoutSeconds: String(settings.readyTimeoutSeconds),
});

export interface Bound {
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly unit: string;
  /** Slider stops, from `min` to `max`. */
  readonly stops: ReadonlyArray<number>;
  readonly whole?: boolean;
}

/** The number typed, if it lies within `bound`; else why not. */
const within = (text: string, bound: Bound): number | string => {
  const value = Number(text.trim());
  if (text.trim() === "" || !Number.isFinite(value)) return `${bound.label} must be a number.`;
  if (value < bound.min || value > bound.max) {
    return `${bound.label} must be between ${bound.min} and ${bound.max} ${bound.unit}.`;
  }
  if (bound.whole === true && !Number.isInteger(value))
    return `${bound.label} must be a whole number.`;
  return value;
};

/** Why the text typed for `bound` cannot be saved, or null once it can. */
export const problemIn = (text: string, bound: Bound) => {
  const value = within(text, bound);
  return typeof value === "string" ? value : null;
};

export const BUILD_BOUNDS = {
  cores: { label: "CPU", min: 1, max: 64, unit: "cores", stops: [1, 2, 4, 8, 16, 32, 64] },
  memoryGiB: {
    label: "Memory",
    min: 1,
    max: 128,
    unit: "GiB",
    stops: [1, 2, 4, 8, 16, 32, 64, 128],
  },
  diskGiB: {
    label: "Disk",
    min: 2,
    max: 1024,
    unit: "GiB",
    stops: [2, 5, 10, 20, 50, 100, 250, 500, 1024],
  },
  timeoutMinutes: {
    label: "Timeout",
    min: 1,
    max: 120,
    unit: "min",
    stops: [1, 5, 10, 15, 30, 60, 90, 120],
    whole: true,
  },
} as const satisfies Record<keyof BuildDraft, Bound>;

export const START_BOUNDS = {
  maxConcurrentStarts: {
    label: "Starts at once",
    min: 1,
    max: 64,
    unit: "starts",
    stops: [1, 2, 4, 8, 16, 32, 64],
    whole: true,
  },
  readyTimeoutSeconds: {
    label: "Ready timeout",
    min: 5,
    max: 3600,
    unit: "s",
    stops: [5, 15, 30, 60, 120, 300, 600, 1800, 3600],
    whole: true,
  },
} as const satisfies Record<keyof StartDraft, Bound>;

/**
 * The settings a build draft saves over `base`, or the first problem with it. An amount still as
 * shown is sent as it was: three decimals of a GiB are not the bytes they stand for.
 */
export const buildSettingsOf = (draft: BuildDraft, base: BuildSettings): BuildSettings | string => {
  const shown = buildDraftOf(base);
  const cores = within(draft.cores, BUILD_BOUNDS.cores);
  if (typeof cores === "string") return cores;
  const memory = within(draft.memoryGiB, BUILD_BOUNDS.memoryGiB);
  if (typeof memory === "string") return memory;
  const disk = within(draft.diskGiB, BUILD_BOUNDS.diskGiB);
  if (typeof disk === "string") return disk;
  const timeout = within(draft.timeoutMinutes, BUILD_BOUNDS.timeoutMinutes);
  if (typeof timeout === "string") return timeout;
  return {
    cpuMillis: cores === Number(shown.cores) ? base.cpuMillis : Math.round(cores * 1000),
    memoryBytes:
      memory === Number(shown.memoryGiB) ? base.memoryBytes : Math.round(memory * Bytes.GiB),
    diskBytes: disk === Number(shown.diskGiB) ? base.diskBytes : Math.round(disk * Bytes.GiB),
    timeoutMinutes: timeout,
  };
};

/** The settings a start draft saves, or the first problem with it. */
export const startSettingsOf = (draft: StartDraft): StartSettings | string => {
  const starts = within(draft.maxConcurrentStarts, START_BOUNDS.maxConcurrentStarts);
  const ready = within(draft.readyTimeoutSeconds, START_BOUNDS.readyTimeoutSeconds);
  if (typeof starts === "string") return starts;
  if (typeof ready === "string") return ready;
  return { maxConcurrentStarts: starts, readyTimeoutSeconds: ready };
};
