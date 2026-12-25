import type { Catalog } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

import { isRunning, needsAttention, viewOf } from "../server/unitView.ts";
import type { Tone } from "../ui/Badge.ts";

type Unit = Catalog.Unit;

export const StateFilter = Schema.Literals(["all", "attention", "running", "stopped"]);
export type StateFilter = typeof StateFilter.Type;
const isStateFilter = Schema.is(StateFilter);

export const stateFilterOf = (value: string): StateFilter => (isStateFilter(value) ? value : "all");

export const stoppedOnPurpose = (unit: Unit) =>
  unit.setup === null && unit.observedState === "stopped" && !needsAttention(unit);

export const STATE_FILTERS: Readonly<
  Record<
    StateFilter,
    {
      readonly label: string;
      readonly none: string;
      readonly matches: (unit: Unit) => boolean;
    }
  >
> = {
  all: { label: "All states", none: "", matches: () => true },
  attention: {
    label: "Attention",
    none: "No servers need attention.",
    matches: needsAttention,
  },
  running: { label: "Running", none: "No servers are running.", matches: isRunning },
  stopped: { label: "Stopped", none: "No servers are stopped.", matches: stoppedOnPurpose },
};

export interface Summary {
  readonly project: Catalog.Project;
  readonly units: ReadonlyArray<Unit>;
  readonly read: "loading" | "failed" | "loaded";
  readonly error: unknown;
  readonly retrying: boolean;
}

export interface Shown {
  readonly summary: Summary;
  /** The servers a search or a state filter matched. Null shows the project whole. */
  readonly only: ReadonlyArray<Unit> | null;
}

const has = (text: string, needle: string) => text.toLowerCase().includes(needle);

/** Keeps a project whose servers are still unread, because they may match. */
export const narrow = (
  summaries: ReadonlyArray<Summary>,
  needle: string,
  state: StateFilter,
): ReadonlyArray<Shown> =>
  summaries.flatMap((summary): ReadonlyArray<Shown> => {
    const named = needle === "" || has(summary.project.name, needle);
    const found = named ? summary.units : summary.units.filter(({ name }) => has(name, needle));
    if (!named && found.length === 0) return [];
    if (state === "all") return [{ summary, only: named ? null : found }];
    if (summary.read !== "loaded") return [{ summary, only: named ? null : found }];
    const only = found.filter(STATE_FILTERS[state].matches);
    return only.length === 0 ? [] : [{ summary, only }];
  });

const TONES: ReadonlyArray<Tone> = ["ok", "danger", "warn", "busy", "idle"];

export interface StateCount {
  readonly label: string;
  readonly tone: Tone;
  readonly count: number;
}

export const countStates = (units: ReadonlyArray<Unit>): ReadonlyArray<StateCount> => {
  const counts = new Map<string, StateCount>();
  for (const unit of units) {
    const { label, tone } = viewOf(unit);
    counts.set(label, { label, tone, count: (counts.get(label)?.count ?? 0) + 1 });
  }
  return Arr.flatMap(TONES, (tone) => [...counts.values()].filter((each) => each.tone === tone));
};

export const attentionTone = (units: ReadonlyArray<Unit>): "danger" | "warn" | null => {
  const tones = units.filter(needsAttention).map((unit) => viewOf(unit).tone);
  if (tones.includes("danger")) return "danger";
  return tones.length > 0 ? "warn" : null;
};
