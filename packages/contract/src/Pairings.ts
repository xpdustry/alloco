/**
 * Pairing: how a CLI gets an agent token without anyone copying one. It shows a short code, a
 * signed-in person enters that code in the panel and picks what the token may do, then the CLI
 * collects the token with a key it never showed.
 */
import * as Schema from "effect/Schema";

import { AgentTokenCreated, TokenMint } from "./Access.ts";
import { Name } from "./Scalars.ts";

/** The panel page where a person enters the code. */
export const PAIRING_PATH = "/account/connect";

const Code = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)).annotate({
  description: "The short code the CLI shows. Case, spaces and dashes do not matter.",
});

const PollKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description: "The private key that collects the token. Never show it or put it in a URL.",
});

export const PairingStart = Schema.Struct({
  name: Name.annotate({ description: "What asks for a token; suggested as the token's name." }),
}).annotate({ identifier: "PairingStart" });
export type PairingStart = typeof PairingStart.Type;

export const PairingStarted = Schema.Struct({
  code: Code,
  pollKey: PollKey,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "PairingStarted",
  description: "Show `code` to the person; keep `pollKey` private.",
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
  description: "Anything but `pending` is answered once; the pairing is then gone.",
});
export type PairingOutcome = typeof PairingOutcome.Type;

export const PairingCode = Schema.Struct({ code: Code }).annotate({ identifier: "PairingCode" });

export const PairingPreview = Schema.Struct({
  name: Name,
  address: Schema.NullOr(Schema.String).annotate({ description: "The IP address that asked." }),
  requestedAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "PairingPreview" });
export type PairingPreview = typeof PairingPreview.Type;

/** What a paired CLI gets: grants of its own, never its owner's whole account. */
const PairedTokenMint = Schema.Struct({
  ...TokenMint.fields,
  followsOwner: Schema.optionalKey(Schema.Literal(false)).annotate({
    description:
      "Pairing creates a token with explicit grants. To follow your account permissions, create a token in the panel or run `alloco token mint --name agent --as-me --expires-at 30d`.",
  }),
}).annotate({ identifier: "PairedTokenMint" });

export const PairingApproval = Schema.Struct({ code: Code, token: PairedTokenMint }).annotate({
  identifier: "PairingApproval",
  description: "Mints `token` for the CLI showing `code`. The secret goes to the CLI only.",
});
