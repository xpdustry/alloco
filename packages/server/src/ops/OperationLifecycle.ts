import { OperationSteps } from "@alloco/contract";
import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as Journal from "./Journal.ts";

const inactive = { impossible: "no step can run here" } as const;
const closed = { impossible: "the operation has ended" } as const;
const noRecovery = { stay: "the operation is not waiting for recovery" } as const;
const noWork = {
  Resume: noRecovery,
  ReleaseLocks: inactive,
  Started: inactive,
  Verified: inactive,
  Failed: inactive,
  Refused: inactive,
  Cancelled: inactive,
  Attention: inactive,
  Completed: inactive,
};
const terminal = {
  ...noWork,
  WorkersStopped: closed,
  Blocked: closed,
  Cleaned: closed,
  Retry: noRecovery,
  Abandon: noRecovery,
};
const ending = {
  ...noWork,
  Retry: { stay: "cleanup may already have discarded the inputs" },
  Cleaned: [
    {
      if: "a step failed",
      when: (state: { readonly failed: boolean }) => state.failed,
      to: "failed",
    },
    { to: "cancelled" },
  ],
  Blocked: { to: "blocked", data: ({ failed }: { readonly failed: boolean }) => ({ failed }) },
} as const;

const lifecycle = Machine.define({
  id: "Operation",
  initial: "running",
  states: {
    running: { data: {}, about: "steps can run", waits: "the step runner" },
    attention: { data: {}, about: "inputs are intact", waits: "retry or abandon" },
    abandoning: { data: {}, about: "abandon was accepted", waits: "worker exit" },
    ending: {
      data: { failed: Schema.Boolean },
      about: "only cleanup can run",
      waits: "worker exit and cleanup",
    },
    blocked: {
      data: { failed: Schema.Boolean },
      about: "cleanup is unfinished",
      waits: "cleanup on restart or abandon",
    },
    done: { data: {}, about: "all steps verified", final: true },
    failed: { data: {}, about: "a step failed and cleanup finished", final: true },
    cancelled: { data: {}, about: "cancellation and cleanup finished", final: true },
  },
  signals: {
    Resume: {},
    ReleaseLocks: {
      standalone: Schema.Boolean,
      copied: Schema.Boolean,
      watching: Schema.Boolean,
    },
    Started: {},
    Verified: {},
    Failed: { destructive: Schema.Boolean },
    Refused: {},
    Cancelled: {},
    Attention: {},
    Completed: { verified: Schema.Boolean },
    WorkersStopped: {},
    Blocked: {},
    Cleaned: { vacant: Schema.Boolean },
    Retry: {},
    Abandon: {},
  },
  facts: {
    irreversible: (state) =>
      state._tag !== "running" && state._tag !== "attention" && state._tag !== "abandoning",
  },
  on: {
    running: {
      Resume: noRecovery,
      ReleaseLocks: [
        {
          if: "a standalone backup has its own copy",
          when: (_, event) => event.standalone && event.copied,
          to: "running",
        },
        {
          if: "a deploy only watches its server",
          when: (_, event) => event.watching,
          to: "running",
        },
        { stay: "the operation still needs its locks" },
      ],
      Started: { to: "running" },
      Verified: { to: "running" },
      Failed: [
        {
          if: "destructive work has started",
          when: (_, event) => event.destructive,
          to: "attention",
        },
        { to: "ending", data: () => ({ failed: true }) },
      ],
      Refused: { to: "ending", data: () => ({ failed: true }) },
      Cancelled: { to: "ending", data: () => ({ failed: false }) },
      Attention: { to: "attention" },
      Completed: [
        { if: "all steps verified", when: (_, event) => event.verified, to: "done" },
        { stay: "a step has not finished" },
      ],
      WorkersStopped: inactive,
      Blocked: inactive,
      Cleaned: inactive,
      Retry: noRecovery,
      Abandon: noRecovery,
    },
    attention: {
      ...noWork,
      Retry: { to: "running" },
      Abandon: { to: "abandoning" },
      Blocked: inactive,
      WorkersStopped: inactive,
      Cleaned: inactive,
    },
    abandoning: {
      ...noWork,
      Abandon: { stay: "already stopping workers" },
      Retry: { stay: "already stopping workers" },
      WorkersStopped: { to: "ending", data: () => ({ failed: false }) },
      Blocked: { to: "attention" },
      Cleaned: [
        { if: "only a hold remains", when: (_, event) => event.vacant, to: "cancelled" },
        { impossible: "cancel the steps before discarding their inputs" },
      ],
    },
    ending: {
      ...ending,
      Abandon: noRecovery,
      WorkersStopped: { to: "ending", data: ({ failed }) => ({ failed }) },
    },
    blocked: {
      ...noWork,
      Retry: ending.Retry,
      Resume: { to: "ending", data: ({ failed }) => ({ failed }) },
      Abandon: { to: "ending", data: ({ failed }) => ({ failed }) },
      WorkersStopped: inactive,
      Blocked: inactive,
      Cleaned: inactive,
    },
    done: terminal,
    failed: terminal,
    cancelled: terminal,
  },
});

export const Operation = Machine.sequence(lifecycle, {
  modes: {
    running: "run",
    abandoning: "unwind",
    ending: "unwind",
    blocked: "wait",
    attention: "wait",
    done: "wait",
    cancelled: "wait",
    failed: "wait",
  },
  done: (step: Journal.StepRecord) => step.state === "done",
  active: (step) => step.state === "running" || step.state === "needs_attention",
  needsCleanup: (step) =>
    step.writers.length > 0 || step.state === "failed" || step.state === "cancelled",
});

export type Event = Machine.Signal<typeof Operation>;
export type State = Machine.State<typeof Operation>;

const hasCopied = Schema.is(
  Schema.Struct({
    tag: Schema.Literal(OperationSteps.BACKUP.copy),
    state: Schema.Literal("running"),
    checkpoint: Schema.Struct({ state: Schema.Struct({ phase: Schema.Literal("copied") }) }),
  }),
);

const isWatching = Schema.is(
  Schema.Struct({
    tag: Schema.Literal(OperationSteps.UNIT.watch),
    state: Schema.Literal("running"),
  }),
);

export const releaseRequest = (kind: string, step: Option.Option<Journal.StepRecord>) =>
  ({
    _tag: "ReleaseLocks",
    standalone: kind === "volume.backup",
    copied: Option.exists(step, hasCopied),
    watching: Option.exists(step, isWatching),
  }) as const;

export const recoveryOf = (operation: Journal.OperationRecord) => {
  const { phase, steps } = operation;
  const retryable =
    phase._tag === "attention" && Arr.some(steps, (step) => step.state === "needs_attention");
  return (["retry", "abandon"] as const).filter(
    (decision) =>
      (decision !== "retry" || retryable) &&
      Operation.decide(phase, { _tag: decision === "retry" ? "Retry" : "Abandon" })._tag ===
        "Moved",
  );
};

export const next = (operation: Journal.OperationRecord, progress: Machine.Progress) =>
  Operation.next(operation.phase, operation.steps, progress);

export const plan = Effect.fn("Operation.plan")(function* (
  operation: Journal.OperationRecord,
  event: Event,
) {
  const from = operation.phase;
  yield* Effect.annotateCurrentSpan({
    operationId: operation.id,
    machine: Operation.id,
    state: from._tag,
    event: event._tag,
  });
  const move = Operation.decide(from, event);
  yield* Effect.annotateCurrentSpan({
    outcome: move._tag,
    branch: move.branch,
    next: move._tag === "Moved" ? move.next._tag : from._tag,
  });
  if (move._tag === "Stayed") return move;
  return { ...move, event: event._tag };
});
