import * as Schema from "effect/Schema";

import { MaskedText } from "#engine/Masking.ts";

export class WorkerVanished extends Schema.TaggedError<WorkerVanished>()("WorkerVanished", {
  containerId: Schema.String,
}) {
  override get message() {
    return `worker ${this.containerId} vanished before its result was read. Check what changed before retrying`;
  }
}

export class WorkerTimedOut extends Schema.TaggedError<WorkerTimedOut>()("WorkerTimedOut", {
  containerId: Schema.String,
  deadlineAt: Schema.Int,
  durationMs: Schema.Int,
  logs: MaskedText,
}) {
  override get message() {
    return `timed out after ${this.durationMs} ms`;
  }
}

/** Worker remained running after stop and SIGKILL; held resources stay locked for manual intervention. */
export class WorkerUnstoppable extends Schema.TaggedError<WorkerUnstoppable>()(
  "WorkerUnstoppable",
  {
    containerId: Schema.String,
  },
) {
  override get message() {
    return `Alloco cannot confirm that worker ${this.containerId} stopped. Stopped servers stay down until the worker is gone. Check its state before retrying or abandoning the operation. If this keeps happening, reboot the node.`;
  }
}

export class WorkerDiskCapReached extends Schema.TaggedError<WorkerDiskCapReached>()(
  "WorkerDiskCapReached",
  {
    exitCode: Schema.Int,
    detail: Schema.String,
    logs: MaskedText,
  },
) {
  override get message() {
    return `disk cap reached: ${this.detail}`;
  }
}

export class WorkerFailed extends Schema.TaggedError<WorkerFailed>()("WorkerFailed", {
  exitCode: Schema.Int,
  logs: MaskedText,
}) {
  override get message() {
    return `exit code ${this.exitCode}`;
  }
}

export class WorkerInvalidSpec extends Schema.TaggedError<WorkerInvalidSpec>()(
  "WorkerInvalidSpec",
  {
    kind: Schema.String,
    reason: Schema.String,
  },
) {
  override get message() {
    return `${this.kind} worker: ${this.reason}`;
  }
}

export type WorkerOutcomeFailure =
  | WorkerVanished
  | WorkerTimedOut
  | WorkerDiskCapReached
  | WorkerFailed;
