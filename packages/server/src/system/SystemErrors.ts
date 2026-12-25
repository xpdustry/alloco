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

/** What stopped an update check or start: the release feed, the image pull, or the engine. */
export class UpdaterUnavailable extends Schema.TaggedError<UpdaterUnavailable>()(
  "UpdaterUnavailable",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.detail;
  }
}

/** Wrong, decided, collected, or expired pairing code or poll key (intentionally indistinguishable). */
export class PairingInvalid extends Schema.TaggedError<PairingInvalid>()("PairingInvalid", {}) {}

/** Too many pairings wait already, from one address or in all. */
export class PairingsFull extends Schema.TaggedError<PairingsFull>()("PairingsFull", {
  retryAfterSeconds: Schema.Int,
}) {}
