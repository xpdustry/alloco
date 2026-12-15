import type { Schemas } from "../api/client.ts";
import { isRunning, needsAttention } from "../units/UnitState.tsx";
import type { Summary } from "./ProjectTile.tsx";

type Unit = Schemas["Unit"];

export interface ShownProject {
  readonly summary: Summary;
  readonly only: ReadonlySet<string> | undefined;
}

export const stoppedOnPurpose = (unit: Unit) =>
  unit.setup === null && unit.observedState === "stopped" && !needsAttention(unit);

export interface StateFilter {
  readonly label: string;
  readonly none: string;
  readonly matches: (unit: Unit) => boolean;
}

export const ATTENTION: StateFilter = {
  label: "Attention",
  none: "No servers need attention.",
  matches: needsAttention,
};

export const STATE_FILTERS: ReadonlyArray<StateFilter> = [
  ATTENTION,
  { label: "Running", none: "No servers are running.", matches: isRunning },
  { label: "Stopped", none: "No servers are stopped.", matches: stoppedOnPurpose },
];

/** Keeps the projects whose servers have not been read: what they hold may well match. */
export const narrow = (
  shown: ReadonlyArray<ShownProject>,
  state: StateFilter | null,
): ReadonlyArray<ShownProject> =>
  state === null
    ? shown
    : shown.flatMap(({ summary, only }): ReadonlyArray<ShownProject> => {
        if (summary.read === "loading" || summary.read === "failed") return [{ summary, only }];
        const hits = summary.units.filter(
          (unit) => only?.has(unit.id) !== false && state.matches(unit),
        );
        return hits.length > 0 ? [{ summary, only: new Set(hits.map((unit) => unit.id)) }] : [];
      });
