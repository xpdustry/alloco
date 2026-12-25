import * as Schema from "effect/Schema";

export class BackupStoreError extends Schema.TaggedError<BackupStoreError>()("BackupStoreError", {
  operation: Schema.String,
  key: Schema.String,
  detail: Schema.String,
  /** The bucket or the network failed this once: the same request may succeed if sent again. */
  transient: Schema.optionalKey(Schema.Boolean),
}) {
  override get message() {
    return `backup store ${this.operation} ${this.key}: ${this.detail}`;
  }
}

export class BackupNotFound extends Schema.TaggedError<BackupNotFound>()("BackupNotFound", {
  key: Schema.String,
}) {
  override get message() {
    return `backup ${this.key} is not in its destination`;
  }
}

export class BackupCorrupt extends Schema.TaggedError<BackupCorrupt>()("BackupCorrupt", {
  key: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {
  override get message() {
    return `backup ${this.key} is corrupt: expected ${this.expected}, found ${this.actual}`;
  }
}

export class BackupDestinationInvalid extends Schema.TaggedError<BackupDestinationInvalid>()(
  "BackupDestinationInvalid",
  { detail: Schema.String },
) {
  override get message() {
    return `backup destination refused: ${this.detail}`;
  }
}
