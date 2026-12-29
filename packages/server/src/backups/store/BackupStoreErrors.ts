import * as Schema from "effect/Schema";

export class BackupStoreError extends Schema.TaggedError<BackupStoreError>()("BackupStoreError", {
  operation: Schema.String,
  key: Schema.String,
  detail: Schema.String,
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

/** An upload is larger than the volume (or any upload) may take; nothing of it was kept. */
export class UploadTooLarge extends Schema.TaggedError<UploadTooLarge>()("UploadTooLarge", {
  limitBytes: Schema.Int,
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}
