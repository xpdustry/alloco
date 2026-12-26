/**
 * `alloco mcp setup`: gets `alloco mcp` its agent token without anyone copying one. The person
 * enters the printed code in the panel and picks what the token may do; the CLI then collects the
 * token and stores it as `auth login` would. Neither the token nor the key collecting it is printed.
 * With `--http`, it shows how to point a client at the node's `/v1/mcp` instead.
 */
import * as NodeOS from "node:os";

import { ClientProblems, Pairings, Refusals } from "@alloco/contract";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { EXIT } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Credentials from "./CredentialStore.ts";

const AGAIN = "run alloco mcp setup again for a new code";
const MAX_NAME = 64;

const defaultName = () => `mcp@${NodeOS.hostname()}`.slice(0, MAX_NAME).trim();

/**
 * The variable the HTTP clients read the token from. Not `ALLOCO_TOKEN`, which would override the
 * CLI's own login, and no `_TOKEN` or `_KEY` at the end, which Cursor does not pass on.
 */
export const BEARER_VARIABLE = "ALLOCO_MCP_BEARER";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** How each client reaches `url` with the token in {@link BEARER_VARIABLE}, never on its command line. */
const httpForms = Effect.fn("McpSetup.httpForms")(function* (url: string) {
  const cursor = yield* encodeJson({
    mcpServers: {
      alloco: { url, headers: { Authorization: `Bearer \${env:${BEARER_VARIABLE}}` } },
    },
  });
  const vsCode = yield* encodeJson({
    inputs: [
      { type: "promptString", id: "alloco-token", description: "alloco token", password: true },
    ],
    servers: {
      alloco: { type: "http", url, headers: { Authorization: "Bearer ${input:alloco-token}" } },
    },
  });
  return [
    "Claude Code",
    `  claude mcp add --transport http alloco '${url}' --header 'Authorization: Bearer \${${BEARER_VARIABLE}}'`,
    "",
    "Codex (~/.codex/config.toml)",
    "  [mcp_servers.alloco]",
    `  url = "${url}"`,
    `  bearer_token_env_var = "${BEARER_VARIABLE}"`,
    "",
    "Cursor (~/.cursor/mcp.json)",
    `  ${cursor}`,
    "",
    "VS Code (.vscode/mcp.json; it asks for the token once and keeps it in its secret storage)",
    `  ${vsCode}`,
  ];
}, Effect.orDie);

const http = Effect.fn("McpSetup.http")(function* (origin: string) {
  const url = `${origin}/v1/mcp`;
  if (yield* Settings.Json) return yield* Render.json({ ok: true, url, variable: BEARER_VARIABLE });
  const forms = yield* httpForms(url);
  for (const line of [
    `MCP over HTTP: ${url}`,
    `Create a token under Account → Agent tokens in the panel. For Claude Code, Codex and Cursor, set ${BEARER_VARIABLE} in the client's environment. VS Code asks for the token when you connect.`,
    "",
    ...forms,
    "",
    "For localhost or SSH tunnels, use stdio. Run alloco mcp setup without --http.",
  ]) {
    yield* Render.out(line);
  }
});

/**
 * Waits until the person decided. The node forgets a pairing that expired, and one whose token it
 * gave out: after a lost answer, no one can tell which.
 */
const decision = Effect.fn("McpSetup.decision")(function* (api: Client.V1, pollKey: string) {
  const interval = yield* Calls.PollInterval;
  const patience = yield* Calls.PollPatience;
  let lost = false;
  const claim = api.auth.claimPairing({ payload: { pollKey } }).pipe(
    Effect.catchTags({
      NotFound: () => Effect.succeed({ status: lost ? "unknown" : "expired" } as const),
    }),
    Loops.retry({
      while: (error) =>
        Effect.map(Refusals.read(error), ({ _tag }) => {
          lost ||= _tag === "unanswered";
          return _tag === "unanswered";
        }),
      schedule: ClientProblems.backoff(interval, patience),
    }),
  );
  return yield* Calls.watched(claim, {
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
  });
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
    http: Flag.Boolean("http").pipe(
      Flag.withDescription(
        "Print HTTP configuration for Claude Code, Codex, Cursor and VS Code. Leaves your CLI login unchanged",
      ),
      Flag.withDefault(false),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Name suggested for the token (default: mcp@<hostname>)"),
      Flag.optional,
    ),
  },
  Effect.fn("McpSetup.setup")(function* ({ url, http: overHttp, name }) {
    const server = Option.isSome(url)
      ? yield* Credentials.parseServer(url.value, "--url")
      : (yield* Credentials.resolve).server;
    if (overHttp) return yield* http(server.origin);
    yield* Credentials.envToken;
    yield* Credentials.prepare;
    const stored = yield* Credentials.read;
    const api = yield* Client.make({ server, credential: Option.none() });
    const suggested = Option.getOrElse(name, defaultName);
    const started = yield* Calls.call(api.auth.startPairing({ payload: { name: suggested } }), {
      429: "too many setups wait for approval; finish one or let it expire",
    });
    // On stderr, so that stdout stays one answer under --json.
    yield* Render.err(`Open  ${server.origin}${Pairings.PAIRING_PATH}`);
    yield* Render.err(`Enter ${started.code}`);
    yield* Render.err(`The code works once, until ${Render.when(started.expiresAt)}.`);
    if (Option.isSome(stored)) {
      yield* Render.err(`Approving replaces the login stored here for ${stored.value.server}.`);
    }
    const outcome = yield* decision(api, started.pollKey);
    if (outcome.status === "unknown") {
      return yield* Calls.refuseWith({
        code: EXIT.waitTimedOut,
        wire: { title: "sent, end unknown", name: suggested },
        lines: [
          "error: an answer of the node was lost, so the token may have been created; nothing was stored",
          `  revoke ${suggested} under Account → Agent tokens in the panel if it is listed, then ${AGAIN}`,
        ],
      });
    }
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
    yield* Credentials.warnIfOverridden(server.origin, secret);
  }),
).pipe(
  Command.withDescription(
    "Pair alloco mcp with the panel using a one-time code. Approval replaces your stored CLI login",
  ),
);
