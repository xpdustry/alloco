import type { Mounter, ReplacePhase } from "./BackupStepStates.ts";

export interface Ending {
  /** What `replace` last recorded: `null` before it recorded anything. */
  readonly phase: ReplacePhase | null;
  readonly keepStopped: boolean;
  readonly abandoned: boolean;
}

/** `leave` changes nothing: the reconciler starts a server that still wants to run. */
export type Placement = "keepStopped" | "start" | "startPaused" | "leave";

export const recorded = (
  wanted: "running" | "stopped",
  observed: Mounter["state"],
): Mounter["state"] | null => (wanted === "running" ? observed : null);

export const placementOf = (before: Mounter["state"], ending: Ending): Placement => {
  switch (ending.phase) {
    case null:
    case "fetched":
      return started(before, ending);
    case "writing":
      return "keepStopped";
    case "replaced":
      if (ending.keepStopped) return "keepStopped";
      return ending.abandoned ? "leave" : started(before, ending);
  }
};

const started = (before: Mounter["state"], { abandoned }: Ending): Placement => {
  switch (before) {
    case "running":
      return "start";
    case "paused":
      return abandoned ? "start" : "startPaused";
    case "stopped":
      return "leave";
  }
};
