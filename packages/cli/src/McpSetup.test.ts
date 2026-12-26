import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import { Command } from "effect/cli";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as Calls from "./ApiCalls.ts";
import { EXIT, run } from "./CliErrors.ts";
import * as Commands from "./Commands.ts";
import * as McpSetup from "./McpSetup.ts";
import { type Answer, node, parsed } from "./TestApi.ts";
import { capturing, exitCode } from "./TestOutput.ts";

const NODE = "https://panel.example.com";
const POLL_KEY = "private-poll-key";
const SECRET = "alloco_tok_k7m4t9.one-time-secret";
const CODE = "BCDF-GHJK";

const APPROVED = {
  status: "approved",
  created: {
    secret: SECRET,
    token: {
      id: "tok_01m83gn9e8ef7bz15dxksj99sv",
      name: "mcp@laptop",
      ownerId: "per_01m83gn9e8ef7bz15dxksj99sv",
      grants: [{ scope: "node", permission: "node.read" }],
      followsOwner: false,
      createdAt: "2026-12-13T10:00:00.000Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    },
  },
};

/** What the node answers once it forgot the pairing. */
const GONE: Answer = {
  status: 404,
  json: {
    type: "https://alloco.dev/problems/not-found",
    title: "Resource not found",
    status: 404,
    id: "pairing",
  },
};

const root = Commands.root([Command.make("mcp").pipe(Command.withSubcommands([McpSetup.setup]))]);

/** One `alloco mcp setup` against a node whose claims answer `outcomes` in turn, then 404. */
const setup = Effect.fn("setup")(function* (
  argv: ReadonlyArray<string>,
  outcomes: ReadonlyArray<Answer>,
  env: Readonly<Record<string, string>> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-setup-" });
  const waiting = [...outcomes];
  const fake = node(({ path }) => {
    if (path === "/v1/auth/pairings") {
      return {
        status: 201,
        json: { code: CODE, pollKey: POLL_KEY, expiresAt: "2026-12-13T10:10:00.000Z" },
      };
    }
    return path === "/v1/auth/pairings/claim" ? (waiting.shift() ?? GONE) : undefined;
  });
  const printed = capturing();
  const exit = yield* run(root, ["mcp", "setup", ...argv]).pipe(
    Effect.provideService(Console.Console, printed.console),
    Effect.provideService(Calls.PollInterval, "1 millis"),
    Effect.provide([
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ ALLOCO_CONFIG_DIR: `${home}/alloco`, ...env }),
      ),
      fake.layer,
    ]),
    Effect.exit,
  );
  const config = `${home}/alloco/config.json`;
  const stored = (yield* fs.exists(config))
    ? yield* Effect.flatMap(fs.readFileString(config), parsed)
    : undefined;
  const text = [...printed.out, ...printed.err].join("\n");
  assert.notInclude(text, SECRET);
  assert.notInclude(text, POLL_KEY);
  return { code: exitCode(exit), ...printed, stored, fake, config };
});

const json = (body: unknown): Answer => ({ status: 200, json: body });
const PENDING = json({ status: "pending" });

describe("alloco mcp setup", () => {
  it.live("names the token to look for when the answer that had it was lost", () =>
    Effect.gen(function* () {
      const ran = yield* setup(["--url", NODE, "--name", "laptop"], [PENDING, { status: 0 }]);
      assert.strictEqual(ran.code, EXIT.waitTimedOut);
      const said = ran.err.join("\n");
      assert.include(said, "the token may have been created");
      assert.include(said, "revoke laptop under Account");
      assert.notInclude(said, "expired");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("shows the address and code, waits, and stores the token as a login", () =>
    Effect.gen(function* () {
      const ran = yield* setup(
        ["--url", `${NODE}/account/connect`, "--name", "laptop", "--json"],
        [PENDING, { status: 0 }, PENDING, json(APPROVED)],
      );
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      const shown = ran.err.join("\n");
      assert.include(shown, `${NODE}/account/connect`);
      assert.include(shown, CODE);
      assert.notInclude(shown, "warning");
      const answer = yield* parsed(ran.out[0]);
      assert.deepStrictEqual(answer, {
        ok: true,
        server: NODE,
        tokenId: APPROVED.created.token.id,
        name: "mcp@laptop",
        config: ran.config,
      });
      assert.deepStrictEqual(ran.stored, {
        server: NODE,
        credential: { kind: "token", secret: SECRET },
      });
      assert.deepStrictEqual(ran.fake.sent[0]?.body, { name: "laptop" });
      assert.isTrue(ran.fake.sent.every((sent) => !sent.path.includes(POLL_KEY)));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("stores nothing when the person denies or lets the code expire", () =>
    Effect.gen(function* () {
      for (const outcomes of [[PENDING, json({ status: "denied" })], [PENDING]]) {
        const ran = yield* setup(["--url", NODE, "--json"], outcomes);
        const answer = yield* parsed(ran.out[0]);
        assert.property(answer, "error");
        assert.strictEqual(ran.code, EXIT.denied);
        assert.isUndefined(ran.stored);
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("never sends a credential it holds, and says when one would win over the new token", () =>
    Effect.gen(function* () {
      const ran = yield* setup(["--url", NODE], [json(APPROVED)], { ALLOCO_TOKEN: "older" });
      assert.strictEqual(ran.code, EXIT.ok);
      assert.include(ran.err.join("\n"), "warning: ");
      assert.isTrue(ran.fake.headers.every((sent) => sent["authorization"] === undefined));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("shows each client the HTTP address, with the token read from a variable", () =>
    Effect.gen(function* () {
      const ran = yield* setup(["--url", NODE, "--http"], []);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      const shown = ran.out.join("\n");
      const url = `${NODE}/v1/mcp`;
      assert.include(shown, `claude mcp add --transport http alloco '${url}'`);
      assert.include(shown, "VS Code asks for the token");
      assert.include(shown, `'Authorization: Bearer \${${McpSetup.BEARER_VARIABLE}}'`);
      assert.include(shown, `bearer_token_env_var = "${McpSetup.BEARER_VARIABLE}"`);
      assert.include(shown, `"Bearer \${env:${McpSetup.BEARER_VARIABLE}}"`);
      assert.include(shown, '"type":"http"');
      assert.include(shown, "alloco mcp setup without --http");
      assert.lengthOf(ran.fake.sent, 0);
      assert.isUndefined(ran.stored);
      const answer = yield* parsed((yield* setup(["--url", NODE, "--http", "--json"], [])).out[0]);
      assert.deepStrictEqual(answer, { ok: true, url, variable: McpSetup.BEARER_VARIABLE });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("refuses an address it cannot use before asking for a code", () =>
    Effect.gen(function* () {
      const ran = yield* setup(["--url", "panel.example.com"], []);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err.join("\n"), "--url");
      assert.lengthOf(ran.fake.sent, 0);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
