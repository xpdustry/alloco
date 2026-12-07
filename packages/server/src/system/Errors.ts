import * as Schema from "effect/Schema";

export class LoginThrottled extends Schema.TaggedError<LoginThrottled>()("LoginThrottled", {
  retryAfterSeconds: Schema.Int,
}) {}

export class SystemBackupFailed extends Schema.TaggedError<SystemBackupFailed>()(
  "SystemBackupFailed",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.detail;
  }
}

/** What stopped an update check or start: the release feed, the image pull, or Docker. */
export class UpdaterUnavailable extends Schema.TaggedError<UpdaterUnavailable>()(
  "UpdaterUnavailable",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.detail;
  }
}
