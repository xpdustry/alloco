import { Access } from "@alloco/contract";
import * as Schema from "effect/Schema";

/** Missing, revoked, expired, or deactivated credential. */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()("Unauthenticated", {}) {}

/** The page where a token's owner adds what it lacks; set only when its owner may do what was refused. */
const ExtendUrl = Schema.optionalKey(Schema.String);

export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", {
  action: Schema.String,
  reason: Schema.String,
  missing: Schema.Array(Access.MissingRight),
  extendUrl: ExtendUrl,
}) {}

/** Caller attempted to grant a permission level higher than they hold on the target scope. */
export class GrantCeilingExceeded extends Schema.TaggedError<GrantCeilingExceeded>()(
  "GrantCeilingExceeded",
  {
    action: Schema.String,
    missing: Schema.Array(Access.MissingRight),
    extendUrl: ExtendUrl,
  },
) {}

export class InvalidCredentials extends Schema.TaggedError<InvalidCredentials>()(
  "InvalidCredentials",
  {},
) {}

export class BootstrapAlreadyCompleted extends Schema.TaggedError<BootstrapAlreadyCompleted>()(
  "BootstrapAlreadyCompleted",
  {},
) {}

export class InvalidBootstrapToken extends Schema.TaggedError<InvalidBootstrapToken>()(
  "InvalidBootstrapToken",
  {},
) {}

/** Wrong, used, withdrawn, or expired invite code (intentionally indistinguishable). */
export class InviteInvalid extends Schema.TaggedError<InviteInvalid>()("InviteInvalid", {}) {}
