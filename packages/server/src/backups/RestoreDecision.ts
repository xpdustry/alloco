import type { Mounter, ReplacePhase } from "./BackupStepStates.ts";

export interface Ending {
  /** What `replace` last recorded: `null` before it recorded anything. */
  readonly phase: ReplacePhase | null;
  readonly keepStopped: boolean;
  readonly abandoned: boolean;
}

export const recorded = (
  wanted: "running" | "stopped",
  observed: Mounter["state"],
): Mounter["state"] | null => (wanted === "running" ? observed : null);

export const placementOf = (
  before: Mounter["state"],
  { phase, keepStopped, abandoned }: Ending,
) => {
  if (phase === "writing" || (phase === "replaced" && keepStopped)) return "keepStopped";
  if (before === "stopped" || (phase === "replaced" && abandoned)) return "leave";
  if (abandoned) return "resume";
  return before === "paused" ? "startPaused" : "start";
};
