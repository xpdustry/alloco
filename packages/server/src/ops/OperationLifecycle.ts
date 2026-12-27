import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Inspectable from "effect/Inspectable";
import * as Schema from "effect/Schema";

import type * as Journal from "./Journal.ts";

const inactive = { impossible: "no step can run here" } as const;
const closed = { impossible: "the operation has ended" } as const;
const noRecovery = { stay: "the operation is not waiting for recovery" } as const;
const noWork = {
  ReleaseLocks: inactive,
  Started: inactive,
  Verified: inactive,
  Invalidated: inactive,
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

export const Operation = Machine.define({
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
      waits: "resume or abandon",
    },
    done: { data: {}, about: "all steps verified", final: true },
    failed: { data: {}, about: "a step failed and cleanup finished", final: true },
    cancelled: { data: {}, about: "cancellation and cleanup finished", final: true },
  },
  signals: {
    ReleaseLocks: { standalone: Schema.Boolean, copied: Schema.Boolean },
    Started: {},
    Verified: {},
    Invalidated: {},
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
      ReleaseLocks: [
        {
          if: "a standalone backup has its own copy",
          when: (_, event) => event.standalone && event.copied,
          to: "running",
        },
        { stay: "the operation still needs its locks" },
      ],
      Started: { to: "running" },
      Verified: { to: "running" },
      Invalidated: { to: "running" },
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
      Abandon: { to: "abandoning" },
      Retry: { stay: "already stopping workers" },
      WorkersStopped: { to: "blocked", data: () => ({ failed: false }) },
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
      ...ending,
      Abandon: { to: "blocked", data: ({ failed }) => ({ failed }) },
      WorkersStopped: { to: "blocked", data: ({ failed }) => ({ failed }) },
    },
    done: terminal,
    failed: terminal,
    cancelled: terminal,
  },
});

export type Event = Machine.Signal<typeof Operation>;
export type State = Machine.State<typeof Operation>;

/** A failed or cancelled step survives a crash before cleanup. It rules out retry even
 * when the operation and a retryable failure both appear as needs_attention in the API. */
const stateOf = (operation: Journal.OperationRecord): State => {
  const { state, steps } = operation;
  if (state !== "running" && state !== "needs_attention") return { _tag: state };
  const failed = Arr.some(steps, (step) => step.state === "failed");
  if (failed || Arr.some(steps, (step) => step.state === "cancelled")) {
    return { _tag: state === "running" ? "ending" : "blocked", failed };
  }
  if (operation.abandoning === true) return { _tag: "abandoning" };
  return { _tag: state === "running" ? "running" : "attention" };
};

const modes = {
  running: "run",
  abandoning: "unwind",
  ending: "unwind",
  blocked: "unwind",
  attention: "wait",
  done: "wait",
  cancelled: "wait",
  failed: "wait",
} as const satisfies Record<State["_tag"], "run" | "unwind" | "wait">;

export const endingOf = (operation: Journal.OperationRecord) =>
  modes[stateOf(operation)._tag] === "unwind";

const active = (step: Journal.StepRecord) =>
  step.state === "running" || step.state === "needs_attention";

export const next = (operation: Journal.OperationRecord, verified: boolean) => {
  const { steps } = operation;
  switch (modes[stateOf(operation)._tag]) {
    case "wait":
      return { _tag: "Wait" } as const;
    case "run": {
      if (!verified) return { _tag: "Verify" } as const;
      const step = steps.find((step) => step.state !== "done");
      return step === undefined
        ? ({ _tag: "Complete" } as const)
        : ({ _tag: "RunStep", step } as const);
    }
    case "unwind":
      return {
        _tag: "Unwind",
        stop: steps,
        cancel: steps.filter(active),
        clean: steps.filter(
          (step) =>
            active(step) ||
            step.writers.length > 0 ||
            step.state === "failed" ||
            step.state === "cancelled",
        ),
      } as const;
  }
};

const isState = (state: Machine.Tagged): state is State =>
  Object.hasOwn(Operation.table.states, state._tag);

export const plan = Effect.fn("Operation.plan")(function* (
  operation: Journal.OperationRecord,
  event: Event,
  at: number,
) {
  const from = stateOf(operation);
  yield* Effect.annotateCurrentSpan({
    operationId: operation.id,
    machine: Operation.id,
    state: from._tag,
    event: event._tag,
  });
  const move = yield* Operation.plan(from, { ...event, at });
  yield* Effect.annotateCurrentSpan({
    outcome: move._tag,
    branch: move.branch,
    next: move._tag === "Moved" ? move.next._tag : from._tag,
  });
  if (move._tag === "Stayed") return move;
  if (!isState(move.next)) return yield* Effect.die("Unknown operation state");
  return { ...move, next: move.next };
});

export const check = (operation: Journal.OperationRecord, expected: State) => {
  const actual = stateOf(operation);
  return Equal.equals(actual, expected)
    ? Effect.void
    : Effect.die(
        `operation ${operation.id} entered ${Inspectable.toStringUnknown(actual)}, expected ${Inspectable.toStringUnknown(expected)}`,
      );
};
