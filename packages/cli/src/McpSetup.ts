/** Gets `alloco mcp` its token without anyone copying one: a person approves a code in the panel. */
import * as NodeOS from "node:os";

import { Pairings } from "@alloco/contract";
import { Flag } from "effect/cli";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { EXIT, stop } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Credentials from "./CredentialStore.ts";

/**
 * The variable an HTTP client reads the token from. Not `ALLOCO_TOKEN`, which would override the
 * CLI's own login, and without `_TOKEN` or `_KEY` at the end, which Cursor does not pass on.
 */
const BEARER_VARIABLE = "ALLOCO_MCP_BEARER";

const http = (origin: string) => {
  const url = `${origin}/api/mcp`;
  return Calls.print({ ok: true, url, variable: BEARER_VARIABLE }, [
    `MCP over HTTP: ${url}`,
    `Create a token under Account → Agent tokens in the panel, and set ${BEARER_VARIABLE} to it where the client runs.`,
    "Claude Code",
    `  claude mcp add --transport http alloco '${url}' --header 'Authorization: Bearer \${${BEARER_VARIABLE}}'`,
    "Codex (~/.codex/config.toml)",
    "  [mcp_servers.alloco]",
    `  url = "${url}"`,
    `  bearer_token_env_var = "${BEARER_VARIABLE}"`,
    "Cursor (~/.cursor/mcp.json)",
    `  {"mcpServers":{"alloco":{"url":"${url}","headers":{"Authorization":"Bearer \${env:${BEARER_VARIABLE}}"}}}}`,
  ]);
};

export const setup = Calls.command(
  "setup",
  "Give alloco mcp a token with a one-time code, which replaces the stored login",
  {
    url: Flag.String("url").pipe(
      Flag.withDescription("The panel's address (default: the node the CLI calls)"),
      Flag.optional,
    ),
    http: Flag.Boolean("http").pipe(
      Flag.withDescription("Print how clients connect over HTTP instead"),
      Flag.withDefault(false),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Name suggested for the token"),
      Flag.withDefault(`mcp@${NodeOS.hostname()}`.slice(0, 64).trim()),
    ),
  },
  Effect.fn("McpSetup.setup")(function* ({ url, http: overHttp, name }) {
    const server = Option.isSome(url)
      ? yield* Credentials.parseServer(url.value)
      : (yield* Credentials.resolve).server;
    if (overHttp) return yield* http(server.origin);
    yield* Credentials.prepare;
    const none = { server, credential: Option.none(), elsewhere: Option.none() };
    const api = yield* Client.make(none);
    const started = yield* api.auth.startPairing({ payload: { name } });
    // On stderr, so that stdout stays one answer under --json.
    yield* Render.err(`Open  ${server.origin}${Pairings.PAIRING_PATH}`);
    yield* Render.err(`Enter ${started.code} (until ${DateTime.formatIso(started.expiresAt)})`);
    const outcome = yield* Calls.until(
      api.auth.claimPairing({ payload: { pollKey: started.pollKey } }),
      ({ status }) => status !== "pending",
    );
    if (outcome.status !== "approved") {
      return yield* stop(EXIT.denied, "error: the request was denied; nothing was stored");
    }
    const { secret, token } = outcome.created;
    const stored = {
      server: server.origin,
      credential: { kind: "token", secret: Redacted.make(secret) },
    } as const;
    const config = yield* Credentials.write(stored);
    yield* Calls.print({ ok: true, server: server.origin, tokenId: token.id, config }, [
      `connected as ${token.name} (${token.id}); alloco mcp now uses it`,
    ]);
    yield* Credentials.warnIfOverridden(stored);
  }),
);
