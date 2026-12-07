import { Access, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";

/** Missing, revoked, expired, or deactivated credential. */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()("Unauthenticated", {}) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", {
  action: Schema.String,
  reason: Schema.String,
  missing: Schema.Array(Access.MissingRight),
}) {}

/** Token exceeded its own grants (within its owner's); an approval request was filed and nothing ran. */
export class ApprovalRequired extends Schema.TaggedError<ApprovalRequired>()("ApprovalRequired", {
  requestId: Ids.RequestId,
}) {}

export class ApprovalRejected extends Schema.TaggedError<ApprovalRejected>()("ApprovalRejected", {
  requestId: Ids.RequestId,
}) {}

/** Caller attempted to grant a permission level higher than they hold on the target scope. */
export class GrantCeilingExceeded extends Schema.TaggedError<GrantCeilingExceeded>()(
  "GrantCeilingExceeded",
  {
    action: Schema.String,
    missing: Schema.Array(Access.MissingRight),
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

export class TokenCannotDecideRequest extends Schema.TaggedError<TokenCannotDecideRequest>()(
  "TokenCannotDecideRequest",
  {},
) {}
