import * as Schema from "effect/Schema";

export class EngineOffline extends Schema.TaggedError<EngineOffline>()("EngineOffline", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `engine offline during ${this.operation}`;
  }
}

/** The daemon answers but the registry behind a lookup did not within `within`: the registry's fault, not the engine's. */
export const registryTimeout = (operation: string, within: string) =>
  EngineError.make({ operation, detail: `the registry did not answer within ${within}` });

/** Object does not exist or lacks this installation's `alloco.installation` label. */
export class EngineNotFound extends Schema.TaggedError<EngineNotFound>()("EngineNotFound", {
  operation: Schema.String,
  kind: Schema.Literals(["container", "network", "volume", "image", "path"]),
  id: Schema.String,
}) {
  override get message() {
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

export class RootlessEngine extends Schema.TaggedError<RootlessEngine>()("RootlessEngine", {
  serverVersion: Schema.String,
}) {
  override get message() {
    return `Docker ${this.serverVersion} runs rootless; alloco needs a rootful daemon and changes nothing on this one.`;
  }
}

export type EngineFailure =
  | EngineOffline
  | EngineNotFound
  | EngineConflict
  | EngineBadRequest
  | EngineError
  | RootlessEngine;
