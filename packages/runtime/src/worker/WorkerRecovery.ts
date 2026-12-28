import type { WorkerKind } from "./WorkerSpecs.ts";

export interface Seen {
  readonly phase: "created" | "running" | "exited";
  readonly startedAt: number | undefined;
  readonly finishedAt: number | undefined;
}

// A second restore can report mutated:false after the first already emptied the volume.
const repeatable = new Set<WorkerKind>([
  "resolve-user",
  "restore-check",
  "backup-copy",
  "backup-pack",
  "seed",
  "hand-over",
  "permissions",
]);

export const neverDispatched = (found: Seen) =>
  found.phase === "created" && found.startedAt === undefined;

// A reboot erases the shim, including its exit status, even if Start already ran.
export const lostTask = (found: Seen) =>
  found.phase === "created" || (found.phase === "exited" && found.finishedAt === undefined);

export const recoveryOf = (phase: "created" | "started", kind: WorkerKind, found: Seen) => {
  if (!lostTask(found)) return "follow";
  if (neverDispatched(found)) return "launch";
  // A paused backup may have started outside the runner. Its writers are already thawed.
  return phase === "started" && repeatable.has(kind) ? "launch" : "vanished";
};
