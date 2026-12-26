import * as Schema from "effect/Schema";

export class EngineOffline extends Schema.TaggedError<EngineOffline>()("EngineOffline", {
  operation: Schema.String,
  cause: Schema.Defect(),
  containerId: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    if (this.containerId !== undefined)
      return `Cannot read the state of container ${this.containerId} during ${this.operation}. Try again.`;
    return `engine offline during ${this.operation}`;
  }
}

export const registryTimeout = (operation: string, within: string) =>
  EngineError.make({ operation, detail: `the registry did not answer within ${within}` });

/** Object does not exist or lacks this installation's `alloco.installation` label. */
export class EngineNotFound extends Schema.TaggedError<EngineNotFound>()("EngineNotFound", {
  operation: Schema.String,
  kind: Schema.Literals(["container", "network", "volume", "image", "path"]),
  id: Schema.String,
  /** For a volume with a record: what is at its path was never accepted, or replaced what was. */
  refused: Schema.optionalKey(Schema.Literals(["unaccepted", "replaced"])),
}) {
  override get message() {
    if (this.refused !== undefined) {
      return `${this.operation}: The disk of ${this.id} is probably not mounted.`;
    }
    return `${this.operation}: no ${this.kind} ${this.id}`;
  }
}

export class EngineConflict extends Schema.TaggedError<EngineConflict>()("EngineConflict", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.operation}: ${this.detail}`;
  }
}

export class EngineBadRequest extends Schema.TaggedError<EngineBadRequest>()("EngineBadRequest", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.operation}: ${this.detail}`;
  }
}

export class EngineError extends Schema.TaggedError<EngineError>()("EngineError", {
  operation: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  detail: Schema.String,
}) {
  override get message() {
    return `${this.operation}: ${this.detail}`;
  }
}

export type EngineFailure =
  | EngineOffline
  | EngineNotFound
  | EngineConflict
  | EngineBadRequest
  | EngineError;
