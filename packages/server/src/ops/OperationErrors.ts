import { Ids, Printable, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

/** Another active operation holds one or more requested resource locks; no locks were acquired. */
export class OperationBusy extends Schema.TaggedError<OperationBusy>()("OperationBusy", {
  locks: Schema.Array(Schema.String),
  operations: Ids.OperationId.pipe(Schema.Array, Schema.optionalKey),
}) {
  override get message() {
    return `busy: ${Arr.join(this.locks, ", ")}`;
  }
}

/** Recovery was requested for an operation not in `needs_attention`. */
export class OperationNotRecoverable extends Schema.TaggedError<OperationNotRecoverable>()(
  "OperationNotRecoverable",
  {
    operationId: Ids.OperationId,
    state: Schema.String,
  },
) {}

export class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()("BudgetExceeded", {
  resource: Schema.Literals(["cpu", "memory", "disk"]),
  requested: Schema.Int,
  available: Schema.Int,
  budget: Schema.Int,
}) {
  override get message() {
    const unit = this.resource === "disk" ? " bytes" : "";
    return `${this.resource}: ${this.requested}${unit} requested, ${this.available} of ${this.budget} available`;
  }
}

/** Persisted step references a handler tag absent from this build. */
export class UnknownStepTag extends Schema.TaggedError<UnknownStepTag>()("UnknownStepTag", {
  tag: Schema.String,
}) {
  override get message() {
    return `no handler for step ${this.tag}`;
  }
}

const Said = {
  /** What happened, in a few words. */
  reason: Schema.String,
  /** What to do, or what a program printed (`Printable.quoted`), each on a line of its own. */
  rest: Schema.String.pipe(Schema.Array, Schema.optionalKey),
};

interface Said {
  readonly reason: string;
  readonly rest?: ReadonlyArray<string>;
}

/** Only `rest` breaks lines: a name or a message with a break in it cannot add one. */
const textOf = ({ reason, rest = [] }: Said) =>
  Arr.join(Arr.map([reason, ...rest], Printable.line), "\n");

/**
 * Step handler failure; ends the operation as `failed` unless a destructive step has started, in
 * which case the operation moves to `needs_attention`.
 */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  ...Said,
}) {
  override get message() {
    return textOf(this);
  }
}

/** The step was called off: the operation ends as `cancelled`, with its cleanup run. */
export class StepCancelled extends Schema.TaggedError<StepCancelled>()("StepCancelled", {
  ...Said,
}) {
  override get message() {
    return textOf(this);
  }
}

/**
 * Non-recoverable step refusal (e.g., invalid input rejected before mutating state). Always runs
 * abandon cleanup and ends the operation as `failed` with locks released, even after a destructive
 * step has started.
 */
export class StepRefused extends Schema.TaggedError<StepRefused>()("StepRefused", {
  ...Said,
  /** The problem the operation's wire record carries, for a refusal a client acts on. */
  problem: Schema.optionalKey(Runtime.OperationProblem),
}) {
  override get message() {
    return textOf(this);
  }
}

const isSaid = Schema.is(Schema.Union([StepFailed, StepCancelled, StepRefused]));

/** `error` in its parts, to say it again with more in `rest`. */
export const saidBy = (error: { readonly message: string }): Required<Said> =>
  isSaid(error)
    ? { reason: error.reason, rest: error.rest ?? [] }
    : { reason: error.message, rest: [] };

/** What the journal keeps of `error`. */
export const recordedText = (error: { readonly message: string }): string => textOf(saidBy(error));
