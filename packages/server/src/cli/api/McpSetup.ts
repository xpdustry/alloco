/**
 * `alloco mcp setup`: gets `alloco mcp` its agent token without anyone copying one. The person
 * enters the printed code in the panel and picks what the token may do; the CLI then collects the
 * token and stores it as `auth login` would. Neither the token nor the key collecting it is printed.
 */
import * as NodeOS from "node:os";

import { Pairings } from "@alloco/contract";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import * as Credentials from "./Credentials.ts";
import { EXIT } from "./Exit.ts";
import * as Render from "./Render.ts";

const AGAIN = "run alloco mcp setup again for a new code";
const MAX_NAME = 64;

const defaultName = () => `mcp@${NodeOS.hostname()}`.slice(0, MAX_NAME).trim();

/** Waits until the person decided; a pairing the node no longer knows has expired. */
const decision = (api: Client.V1, pollKey: string) =>
  Calls.watched(
    api.auth
      .claimPairing({ payload: { pollKey } })
      .pipe(Effect.catchTags({ NotFound: () => Effect.succeed({ status: "expired" } as const) })),
    {
      settled: (outcome) => outcome.status !== "pending",
      waitingFor: () => "Waiting for approval…",
      keepsGoing: "nothing was stored",
      followUp: AGAIN,
      unknown: "whether it was approved is unknown, and nothing was stored",
      timedOut: () => ({
        code: EXIT.waitTimedOut,
        wire: { title: "wait timed out" },
        lines: ["error: stopped waiting for approval; nothing was stored", `  ${AGAIN}`],
      }),
    },
  );

/** Stored logins yield to flags and the environment, which would leave the new token unused. */
const warnIfOverridden = Effect.fn("McpSetup.warnIfOverridden")(function* (
  origin: string,
  secret: string,
) {
  const next = yield* Credentials.resolve;
  const used =
    next.server.origin === origin &&
    Option.exists(next.credential, (held) => Redacted.value(held.secret) === secret);
  if (used) return;
  yield* Render.err(
    "warning: --server, --token, ALLOCO_URL or ALLOCO_TOKEN overrides what was just stored; unset it for alloco mcp to use this token.",
  );
});

export const setup = Command.make(
  "setup",
  {
    url: Flag.String("url").pipe(
      Flag.withMetavar("URL"),
      Flag.withDescription(
        "The node's panel address (default: --server, ALLOCO_URL or the stored login)",
      ),
      Flag.optional,
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Name suggested for the token (default: mcp@<hostname>)"),
      Flag.optional,
    ),
  },
  Effect.fn("McpSetup.setup")(function* ({ url, name }) {
    const server = Option.isSome(url)
      ? yield* Credentials.parseServer(url.value, "--url")
      : (yield* Credentials.resolve).server;
    yield* Credentials.prepare;
    const stored = yield* Credentials.read;
    const api = yield* Client.make({ server, credential: Option.none() });
    const started = yield* Calls.call(
      api.auth.startPairing({ payload: { name: Option.getOrElse(name, defaultName) } }),
      { 429: "too many setups wait for approval; finish one or let it expire" },
    );
    // On stderr, so that stdout stays one answer under --json.
    yield* Render.err(`Open  ${server.origin}${Pairings.PAIRING_PATH}`);
    yield* Render.err(`Enter ${started.code}`);
    yield* Render.err(`The code works once, until ${Render.when(started.expiresAt)}.`);
    if (Option.isSome(stored)) {
      yield* Render.err(`Approving replaces the login stored here for ${stored.value.server}.`);
    }
    const outcome = yield* decision(api, started.pollKey);
    if (outcome.status !== "approved") {
      const title = outcome.status === "denied" ? "The request was denied." : "The code expired.";
      return yield* Calls.refuseWith({
        code: EXIT.denied,
        wire: { title },
        lines: [`error: ${title} Nothing was stored. ${AGAIN}`],
      });
    }
    const { secret, token } = outcome.created;
    const config = yield* Credentials.write({
      server: server.origin,
      credential: { kind: "token", secret },
    });
    yield* Render.done(
      `connected as ${token.name} (${token.id}); stored at ${config}. alloco mcp now uses it.`,
      { server: server.origin, tokenId: token.id, name: token.name, config },
    );
    yield* warnIfOverridden(server.origin, secret);
  }),
).pipe(
  Command.withDescription(
    "Connect alloco mcp to a node: prints a short code to approve in the panel, then stores the agent token you granted there",
  ),
);
