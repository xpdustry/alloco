import * as Schema from "effect/Schema";

import { AgentTokenCreated, TokenMint } from "./Access.ts";
import { Name } from "./Scalars.ts";

export const PAIRING_PATH = "/account/connect";

const Code = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)).annotate({
  description: "Short pairing code displayed by the CLI. Case, spaces, and dashes are ignored.",
});

const PollKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description:
    "Private polling secret used by the CLI to claim the approved token. Never display it or put it in a URL.",
});

export const PairingStart = Schema.Struct({
  name: Name.annotate({
    description: "Client name requesting a token; used as the suggested token name.",
  }),
}).annotate({ identifier: "PairingStart" });
export type PairingStart = typeof PairingStart.Type;

export const PairingStarted = Schema.Struct({
  code: Code,
  pollKey: PollKey,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "PairingStarted",
  description: "Display `code` to the user and keep `pollKey` private.",
});
export type PairingStarted = typeof PairingStarted.Type;

export const PairingClaim = Schema.Struct({ pollKey: PollKey }).annotate({
  identifier: "PairingClaim",
});

export const PairingOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending") }),
  Schema.Struct({ status: Schema.Literal("denied") }),
  Schema.Struct({ status: Schema.Literal("approved"), created: AgentTokenCreated }),
]).annotate({
  identifier: "PairingOutcome",
  description:
    "Current pairing status. Final outcomes (`approved` or `denied`) are returned once and then deleted.",
});
export type PairingOutcome = typeof PairingOutcome.Type;

export const PairingCode = Schema.Struct({ code: Code }).annotate({ identifier: "PairingCode" });

export const PairingPreview = Schema.Struct({
  name: Name,
  address: Schema.NullOr(Schema.String).annotate({
    description: "Client IP address that started the pairing.",
  }),
  requestedAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "PairingPreview" });
export type PairingPreview = typeof PairingPreview.Type;

const PairedTokenMint = Schema.Struct({
  ...TokenMint.fields,
  followsOwner: Schema.optionalKey(Schema.Literal(false)).annotate({
    description:
      "Pairing creates a token with explicit grants. To follow your account permissions, create a token in the panel or run `alloco token mint --name agent --as-me --expires-at 30d`.",
  }),
}).annotate({ identifier: "PairedTokenMint" });

export const PairingApproval = Schema.Struct({ code: Code, token: PairedTokenMint }).annotate({
  identifier: "PairingApproval",
  description:
    "Approves pairing for `code` and mints `token`. Only the polling CLI receives the secret.",
});
