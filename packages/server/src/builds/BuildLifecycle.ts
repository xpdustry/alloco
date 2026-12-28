import * as Machine from "@alloco/core/machines/Machine.ts";

export type Outcome =
  | { readonly outcome: "succeeded"; readonly imageId: string; readonly imageBytes: number }
  | { readonly outcome: "failed" | "cancelled"; readonly error: string };

interface Recorded {
  readonly outcome: Outcome["outcome"] | null;
  readonly cancel_requested_at: number | null;
}

const closed = { stay: "the build has already finished" } as const;
const terminal = { Cancel: closed, succeeded: closed, failed: closed, cancelled: closed };
const cancel = { to: "cancelled" } as const;

const Build = Machine.define({
  id: "Build",
  initial: "running",
  states: {
    running: { data: {}, about: "the build may run", waits: "build result" },
    stopping: { data: {}, about: "cancellation won the race", waits: "worker shutdown" },
    succeeded: { data: {}, about: "the image may be deployed", waits: "deploy or cancellation" },
    withdrawn: { data: {}, about: "the image was built but its deploy was cancelled", final: true },
    failed: { data: {}, about: "the build failed", final: true },
    cancelled: { data: {}, about: "the build was cancelled", final: true },
  },
  signals: { Cancel: {}, succeeded: {}, failed: {}, cancelled: {} },
  on: {
    running: {
      Cancel: { to: "stopping" },
      succeeded: { to: "succeeded" },
      failed: { to: "failed" },
      cancelled: cancel,
    },
    stopping: {
      Cancel: { stay: "already stopping" },
      succeeded: cancel,
      failed: cancel,
      cancelled: cancel,
    },
    succeeded: { ...terminal, Cancel: { to: "withdrawn" } },
    withdrawn: terminal,
    failed: terminal,
    cancelled: terminal,
  },
});

export const phaseOf = (row: Recorded) => {
  const phase = row.outcome ?? "running";
  return row.cancel_requested_at === null
    ? phase
    : Build.transition({ _tag: phase }, { _tag: "Cancel", at: row.cancel_requested_at })._tag;
};

export const settle = (row: Recorded, proposed: Outcome, at: number): Outcome | null => {
  const phase = phaseOf(row);
  const next = Build.transition({ _tag: phase }, { _tag: proposed.outcome, at })._tag;
  if (next === phase) return null;
  return next === proposed.outcome
    ? proposed
    : { outcome: "cancelled", error: "Cancelled before it finished." };
};
