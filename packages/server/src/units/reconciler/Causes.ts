import type { RunCause } from "./Decisions.ts";

export const HALTED_CAUSE = "Crashed 3 times within 10 minutes: alloco stopped restarting it.";
export const NOT_ENOUGH_BUDGET = "Not enough budget";
export const DISK_LIMIT_CAUSE = "Stopped by alloco: over its disk limit.";
export const WAITING_CAUSE = "Waiting for its dependencies.";
export const QUEUED_CAUSE = "Waiting for its turn to start.";
export const RECOVERING_CAUSE = "Waiting for the engine to finish recovering.";

export const ENDED_CAUSE: Readonly<Record<RunCause, string>> = {
  crash: "Crashed.",
  "after OOM": "Exited after running out of memory.",
  "planned stop": "Stopped.",
  "manual stop": "Stopped outside alloco.",
  "engine restart": "Stopped while the engine restarted.",
  unknown: "Exited, and alloco could not tell how.",
};
