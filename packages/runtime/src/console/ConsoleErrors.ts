import { Console } from "@alloco/contract";
import * as Schema from "effect/Schema";

export class ConsoleNotAttached extends Schema.TaggedError<ConsoleNotAttached>()(
  "ConsoleNotAttached",
  { unitId: Schema.String },
) {
  override get message() {
    return `the console of ${this.unitId} is not attached`;
  }
}

export class ConsoleCommandTooLong extends Schema.TaggedError<ConsoleCommandTooLong>()(
  "ConsoleCommandTooLong",
  {},
) {
  override get message() {
    return Console.COMMAND_TOO_LONG;
  }
}

export class ConsoleWriteFailed extends Schema.TaggedError<ConsoleWriteFailed>()(
  "ConsoleWriteFailed",
  { unitId: Schema.String, detail: Schema.String },
) {
  override get message() {
    return `writing to the console of ${this.unitId} failed: ${this.detail}`;
  }
}

export class ConsoleWaitTimeout extends Schema.TaggedError<ConsoleWaitTimeout>()(
  "ConsoleWaitTimeout",
  { unitId: Schema.String, text: Schema.String, timeoutMs: Schema.Int },
) {
  override get message() {
    return `no console line of ${this.unitId} contained "${this.text}" within ${this.timeoutMs} ms`;
  }
}

export class ConsoleRingError extends Schema.TaggedError<ConsoleRingError>()("ConsoleRingError", {
  unitId: Schema.String,
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `console ring of ${this.unitId}: ${this.operation} failed: ${this.detail}`;
  }
}
