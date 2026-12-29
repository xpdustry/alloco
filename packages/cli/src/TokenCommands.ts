import { TokenExtension } from "@alloco/contract";
import { Argument, Flag } from "effect/cli";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { usage } from "./CliErrors.ts";
import * as Credentials from "./CredentialStore.ts";
import * as Durations from "./Durations.ts";
import { roleIdOf } from "./EndpointFields.ts";

const addition = (flag: string, text: string) => {
  const read = TokenExtension.parseAddition(text);
  return read === undefined
    ? usage(
        `--${flag}: ${TokenExtension.misplaced(text) ?? "expected PERMISSION on the node, or PERMISSION:ID"}`,
      )
    : Effect.succeed(read);
};

/** `SCOPE=ROLE`, such as `project:prj_k7m4t9=viewer`, or `PERMISSION[:ID]`. */
export const grant = (text: string) => {
  const [scope = "", role] = text.split("=");
  if (role === undefined) return addition("grant", text);
  return TokenExtension.isScope(scope)
    ? Effect.succeed({ scope, roleId: roleIdOf(role) })
    : usage("--grant: expected SCOPE=ROLE, such as project:prj_k7m4t9=viewer");
};

/** `30d` from now, a date, or `never`. */
export const expiry = Effect.fn("Tokens.expiry")(function* (text: string) {
  if (text === "never") return null;
  const seconds = Durations.secondsIn(text);
  const now = yield* DateTime.now;
  // Read as a date, a bare number such as 3650 would be a year.
  const at = Number.isNaN(seconds)
    ? Option.filter(DateTime.make(text), () => /^\d{4}-/u.test(text))
    : Option.some(DateTime.add(now, { seconds }));
  return Option.isSome(at)
    ? DateTime.formatIso(at.value)
    : yield* usage("--expires-at: expected 30d, a date such as 2027-06-30T00:00:00Z, or never");
});

export const extendUrl = Calls.command(
  "extend-url",
  "Print the link where a token's owner can add permissions to it",
  {
    token: Argument.String("token").pipe(
      Argument.withDescription("Token ID (tok_...); the one the CLI uses if left out"),
      Argument.optional,
    ),
    add: Flag.String("add").pipe(
      Flag.withMetavar("PERMISSION[:ID]"),
      Flag.withDescription("Permission to ask for, on an ID or the whole node (repeatable)"),
      Flag.atLeast(1),
    ),
    reason: Flag.String("reason").pipe(
      Flag.withDescription("Why, in one line for the token's owner"),
      Flag.optional,
    ),
  },
  Effect.fn("Tokens.extendUrl")(function* ({ token, add, reason }) {
    const additions = yield* Effect.forEach(add, (text) => addition("add", text), {
      concurrency: 1,
    });
    const connection = yield* Credentials.resolve;
    const tokenId = Option.isSome(token)
      ? token.value
      : (yield* (yield* Client.connect).auth.me()).tokenId;
    if (tokenId === null) return yield* usage("you are signed in as a person: name the token");
    const url = TokenExtension.build(
      { tokenId, add: additions, reason: Option.getOrNull(reason) },
      connection.server.origin,
    );
    if (url === undefined) {
      return yield* usage(
        `expected a token ID (tok_...) and at most ${TokenExtension.MAX_ADDITIONS} permissions`,
      );
    }
    yield* Calls.print({ url }, [url]);
  }),
);
