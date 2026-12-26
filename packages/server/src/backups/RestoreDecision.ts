import type { Mounter } from "./BackupStepStates.ts";

/** What a restore did to the volume by the time it lets its servers go. */
export type Outcome =
  | { readonly _tag: "untouched" }
  | { readonly _tag: "partial" }
  | { readonly _tag: "replaced"; readonly keepStopped: boolean; readonly abandoned: boolean };

/** `leave` changes nothing: the reconciler starts a server that still wants to run. */
export type Placement = "keepStopped" | "start" | "startPaused" | "leave";

/** The state to record for a server a restore stops: `null` if nobody wants it running. */
export const recorded = (
  wanted: "running" | "stopped",
  observed: Mounter["state"],
): Mounter["state"] | null => (wanted === "running" ? observed : null);

/** What happens to a recorded server once the restore ends with `outcome`. */
export const placementOf = (before: Mounter["state"], outcome: Outcome): Placement => {
  switch (outcome._tag) {
    case "partial":
      return "keepStopped";
    case "replaced":
      if (outcome.keepStopped) return "keepStopped";
      if (outcome.abandoned) return "leave";
      return started(before);
    case "untouched":
      return started(before);
  }
};

const started = (before: Mounter["state"]): Placement => {
  switch (before) {
    case "running":
      return "start";
    case "paused":
      return "startPaused";
    case "stopped":
      return "leave";
  }
};
