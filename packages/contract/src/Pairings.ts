import * as Schema from "effect/Schema";

import { AgentTokenCreated, TokenMint } from "./Access.ts";
import { Name } from "./Scalars.ts";

export const PAIRING_PATH = "/account/connect";

const Code = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)).annotate({
  description: "Pairing code (case, spaces and dashes ignored).",
});

const PollKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description: "Private polling secret. Never display or put in a URL.",
});

export const PairingStart = Schema.Struct({
  name: Name,
}).annotate({ identifier: "PairingStart" });

export const PairingStarted = Schema.Struct({
  code: Code,
  pollKey: PollKey,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "PairingStarted",
  description: "Show `code` to the user; keep `pollKey` private.",
});

export const PairingClaim = Schema.Struct({ pollKey: PollKey }).annotate({
  identifier: "PairingClaim",
});

export const PairingOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending") }),
  Schema.Struct({ status: Schema.Literal("denied") }),
  Schema.Struct({ status: Schema.Literal("approved"), created: AgentTokenCreated }),
]).annotate({
  identifier: "PairingOutcome",
  description: "`approved` and `denied` are returned once and then deleted.",
});
export type PairingOutcome = typeof PairingOutcome.Type;

export const PairingCode = Schema.Struct({ code: Code }).annotate({ identifier: "PairingCode" });

export const PairingPreview = Schema.Struct({
  name: Name,
  address: Schema.NullOr(Schema.String),
  requestedAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "PairingPreview" });
export type PairingPreview = typeof PairingPreview.Type;

const PairedTokenMint = Schema.Struct({
  ...TokenMint.fields,
  followsOwner: Schema.optionalKey(Schema.Literal(false)).annotate({
    description: "Pairing only creates tokens with explicit grants.",
  }),
}).annotate({ identifier: "PairedTokenMint" });

export const PairingApproval = Schema.Struct({ code: Code, token: PairedTokenMint }).annotate({
  identifier: "PairingApproval",
  description: "Approves `code` and mints `token`; only the polling CLI receives the secret.",
});
