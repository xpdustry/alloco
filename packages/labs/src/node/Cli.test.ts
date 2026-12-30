/**
 * `alloco` end to end: the unified CLI and its MCP server against the seeded fake node, over
 * real loopback HTTP, the way a person, a script or an agent drives it.
 */
import * as NodeHttp from "node:http";

import * as Render from "@alloco/cli/CliRender.ts";
import { capturing, exitCode } from "@alloco/cli/TestOutput.ts";
import { Access, Catalog, FileMode, TokenExtension } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import * as Cli from "@alloco/server/app/Cli.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as FakeNode from "#FakeNode.ts";

/** Where the file's fake node listens, once it booted. */
const Origin = Context.Reference<string>("alloco/app/Cli.test/Origin", { defaultValue: () => "" });

const UPDATE_DELAY = Duration.millis(400);

/** A seeded fake node on its own loopback port. */
const node = Layer.effect(
  Origin,
  Effect.gen(function* () {
    const port = yield* freePort;
    const dataDir = yield* FakeNode.tempDataDir;
    yield* Layer.build(FakeNode.layer({ port, dataDir, panelDir: dataDir, slow: UPDATE_DELAY }));
    return `http://127.0.0.1:${port}`;
  }),
).pipe(Layer.provide(TestStore.platform));

interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * One `alloco` run: its exit code and what it printed, with `env` as its whole environment, on a
 * stdin that is a pipe unless `terminal`.
 */
const alloco = Effect.fn("alloco")(function* (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  stdio: Layer.Layer<Stdio.Stdio> = Stdio.layerTest({}),
  terminal = false,
  printed = capturing(),
) {
  const exit = yield* Cli.run(argv).pipe(
    Effect.provideService(Console.Console, printed.console),
    Effect.provideService(Render.InteractiveIn, terminal),
    Effect.provide(stdio),
    Effect.provide([
      ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
      BunServices.layer,
      Client.layer,
    ]),
    Effect.exit,
  );
  const code = exitCode(exit);
  const ran: Ran = { code, out: Arr.join(printed.out, "\n"), err: Arr.join(printed.err, "\n") };
  return ran;
});

/** Runs and expects `code`, saying what was printed when it is not. */
const expect = Effect.fn("expect")(function* (
  code: number,
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) {
  const ran = yield* alloco(argv, env);
  assert.strictEqual(ran.code, code, `alloco ${Arr.join(argv, " ")}\n${ran.out}\n${ran.err}`);
  return ran;
});

/** The `--json` answer of a run expected to succeed. */
const answer = <S extends Schema.Top>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
  return Effect.fn("answer")(function* (
    argv: ReadonlyArray<string>,
    env: Readonly<Record<string, string>>,
  ) {
    const ran = yield* expect(0, [...argv, "--json"], env);
    return yield* decode(ran.out);
  });
};

/** A fresh, empty config directory and the environment a run sees. */
const environment = Effect.fn("environment")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-cli-" });
  const origin = yield* Origin;
  const env: Record<string, string> = {
    HOME: home,
    ALLOCO_CONFIG_DIR: `${home}/alloco`,
    ALLOCO_URL: origin,
  };
  return env;
});

const orgs = answer(Access.OrganisationList);
const projects = answer(Catalog.ProjectList);
const units = answer(Catalog.UnitList);
const minted = answer(Access.AgentTokenCreated);

/** Signs `env` in as the seeded admin, and the survival project's paper game. */
const signedIn = Effect.fn("signedIn")(function* (env: Readonly<Record<string, string>>) {
  yield* expect(0, ["auth", "login", "--username", "admin"], {
    ...env,
    ALLOCO_PASSWORD: "alloco-fake-admin",
  });
  const listedProjects = yield* projects(["project", "list"], env);
  const [project] = listedProjects.projects;
  assert.isDefined(project);
  const listed = yield* units(["unit", "list", "--project", project.id], env);
  const paper = Arr.findFirst(listed.units, (unit) => unit.name === "paper");
  if (paper._tag === "None") return assert.fail("the fake node seeds a paper game");
  return { project: project.id, org: project.organisationId, paper: paper.value.id };
});

/** A Viewer token on `project`: it may read, and every change it makes is refused. */
const viewerToken = (env: Readonly<Record<string, string>>, project: string) =>
  minted(
    [
      "token",
      "mint",
      "--name",
      "agent",
      "--grant",
      `project:${project}=viewer`,
      "--expires-at",
      "30d",
    ],
    env,
  );

/** The additions a grant-extension link asks for, once it names `token`. */
const extensionOf = (link: string, token: string) => {
  const url = new URL(link, "http://link.invalid");
  const extension = TokenExtension.parse(url.pathname, url.search);
  assert.strictEqual(extension?.tokenId, token, link);
  return Arr.map(extension?.add ?? [], TokenExtension.formatAddition);
};

/** The extension link a refusal printed on stderr. */
const linkIn = (err: string) => {
  const link = /^\S*\/account\/tokens\/\S+$/mu.exec(err)?.[0];
  assert.isDefined(link, err);
  return link ?? "";
};

const MISSING_UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";

layer(node.pipe(Layer.provideMerge(TestStore.platform)), { excludeTestServices: true })(
  "app/Cli",
  (it) => {
    describe("alloco over /api", () => {
      it.effect("stores a login owner-only and reads through it, in wire shape under --json", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const fs = yield* FileSystem.FileSystem;
          const seeded = yield* signedIn(env);
          const stat = yield* fs.stat(`${env["ALLOCO_CONFIG_DIR"]}/config.json`);
          assert.strictEqual(
            FileMode.fromStat(stat.mode),
            FileMode.of({ owner: { r: true, w: true } }),
          );

          const listed = yield* orgs(["org", "list"], env);
          assert.deepStrictEqual(
            Arr.map(listed.organisations, (org) => org.name),
            ["Fake Games"],
          );
          const whoami = yield* expect(0, ["auth", "whoami"], env);
          assert.match(whoami.out, /^person.username: admin$/mu);
          const table = yield* expect(0, ["unit", "list", "--project", seeded.project], env);
          assert.match(table.out, /^UNIT +NAME +KIND +STATE +READY +CPU +MEMORY$/mu);
          // Limits as the table writes them: another row edits paper's on the file's shared node.
          assert.match(table.out, /paper +game +running +(?:yes|no) +\d+m +\d+ [MG]iB$/mu);
          const volumes = yield* expect(0, ["volume", "list", "--project", seeded.project], env);
          assert.match(volumes.out, /world +2 GiB +.*unitName=paper/u);

          const badId = yield* expect(2, ["unit", "get", "paper"], env);
          assert.include(badId.err, "unit: expected an ID like unt_k7m4t9");
          const missing = yield* expect(4, ["unit", "get", MISSING_UNIT], env);
          assert.match(missing.err, /Resource not found \(404\)/u);
          const taken = yield* expect(
            5,
            ["project", "create", "--org", seeded.org, "--name", "survival"],
            env,
          );
          assert.match(taken.err, /code: name_taken/u);

          yield* expect(0, ["auth", "logout"], env);
          const kept = yield* fs.exists(`${env["ALLOCO_CONFIG_DIR"]}/config.json`);
          assert.isFalse(kept);
          yield* expect(3, ["org", "list"], env);
        }).pipe(Effect.scoped),
      );

      it.effect("never sends a stored login to another node", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          yield* signedIn(env);
          const elsewhere = { ...env, ALLOCO_URL: "http://127.0.0.1:9" };
          const unreachable = yield* expect(1, ["auth", "whoami"], elsewhere);
          assert.match(unreachable.err, /cannot reach node/u);
          const origin = yield* Origin;
          yield* expect(0, ["auth", "whoami", "--server", origin], elsewhere);
        }).pipe(Effect.scoped),
      );

      it.effect("powers a unit, types into its console and reads the echo back", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const { paper } = yield* signedIn(env);
          const restarted = yield* expect(0, ["unit", "restart", paper], env);
          assert.match(restarted.out, /^state: running$/mu);
          const sent = yield* answer(Schema.Struct({ seq: Schema.Int }))(
            ["unit", "console", "send", paper, "say", "hello", "there"],
            env,
          );
          const output = yield* expect(
            0,
            ["unit", "console", "output", paper, "--after", String(sent.seq - 1)],
            env,
          );
          assert.include(output.out, `${sent.seq} say hello there`);
        }).pipe(Effect.scoped),
      );

      it.effect("refuses a token what it lacks with a link, and runs once its owner adds it", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const { project, paper } = yield* signedIn(env);
          const { token, secret } = yield* viewerToken(env, project);
          const asToken = { ...env, ALLOCO_TOKEN: secret };

          const read = yield* expect(0, ["unit", "get", paper], asToken);
          assert.include(read.out, "name: paper");

          const refused = yield* expect(3, ["unit", "restart", paper], asToken);
          assert.include(
            refused.err,
            `  missing: “Start, stop, restart and resolve alerts” (power.control) on server ${paper}`,
          );
          assert.include(refused.err, "  the token's owner can add it at:");
          assert.deepStrictEqual(extensionOf(linkIn(refused.err), token.id), [
            `power.control:${paper}`,
          ]);
          const wire = yield* expect(3, ["unit", "restart", paper, "--json"], asToken);
          const problem = yield* decodeJson(wire.out);
          assert.containSubset(problem, {
            error: {
              status: 403,
              missing: [
                { kind: "permission", permission: "power.control", scope: `unit:${paper}` },
              ],
            },
          });
          const asked = yield* expect(
            0,
            ["token", "extend-url", "--add", `power.control:${paper}`, "--reason", "restart it"],
            asToken,
          );
          assert.deepStrictEqual(extensionOf(asked.out, token.id), [`power.control:${paper}`]);
          assert.include(asked.out, "reason=restart+it");

          const widened = yield* expect(
            0,
            [
              "token",
              "update",
              token.id,
              "--grant",
              `project:${project}=viewer`,
              "--grant",
              `power.control:${paper}`,
            ],
            env,
          );
          assert.include(widened.out, `scope=project:${project} roleId=viewer`);
          assert.include(widened.out, `scope=unit:${paper} permission=power.control`);
          const restarted = yield* expect(0, ["unit", "restart", paper], asToken);
          assert.match(restarted.out, /^action: restart$/mu);

          const shown = yield* expect(0, ["token", "show", token.id], env);
          assert.include(shown.out, `scope=unit:${paper} permission=power.control`);
          const mints = yield* expect(
            3,
            [
              "token",
              "mint",
              "--name",
              "wider",
              "--grant",
              `project:${project}=viewer`,
              "--expires-at",
              "30d",
            ],
            asToken,
          );
          assert.include(mints.err, "missing: a person signed in, not a token");
          yield* expect(0, ["token", "revoke", token.id], env);
          const revoked = yield* expect(3, ["unit", "get", paper], asToken);
          assert.match(revoked.err, /\(401\)/u);
        }).pipe(Effect.scoped),
      );
    });

    describe("alloco mcp", () => {
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();

      const Message = Schema.fromJsonString(
        Schema.Struct({
          id: Schema.Int.pipe(Schema.NullOr, Schema.optionalKey),
          result: Schema.optionalKey(Schema.Unknown),
          error: Schema.optionalKey(Schema.Struct({ code: Schema.Int, message: Schema.String })),
        }),
      );
      const decodeMessage = Schema.decodeEffect(Message);
      const errorCode = (message: typeof Message.Type) => message.error?.code;
      const ToolResult = Schema.Struct({
        isError: Schema.optionalKey(Schema.Boolean),
        structuredContent: Schema.optionalKey(Schema.Unknown),
        content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String })),
      });
      const decodeToolResult = Schema.decodeUnknownEffect(ToolResult);
      const ToolList = Schema.Struct({
        tools: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            description: Schema.String,
            inputSchema: Schema.Unknown,
            annotations: Schema.Struct({ readOnlyHint: Schema.Boolean }),
          }),
        ),
      });
      const decodeToolList = Schema.decodeUnknownEffect(ToolList);
      const decodeInitialized = Schema.decodeUnknownEffect(
        Schema.Struct({ instructions: Schema.String }),
      );
      const Problem = Schema.fromJsonString(
        Schema.Struct({ status: Schema.Int, hint: Schema.String }),
      );
      const decodeProblem = Schema.decodeUnknownEffect(Problem);

      /** `alloco mcp` on a pipe: lines in, lines out, until stdin closes. */
      const session = Effect.fn("session")(function* (
        env: Readonly<Record<string, string>>,
        argv: ReadonlyArray<string> = ["mcp"],
      ) {
        const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const output = yield* Queue.unbounded<string>();
        const stdio = Stdio.layerTest({
          stdin: Stream.fromQueue(input),
          stdout: () =>
            Sink.forEach((chunk: string | Uint8Array) =>
              Queue.offerAll(
                output,
                Arr.filter(
                  (typeof chunk === "string" ? chunk : decoder.decode(chunk)).split("\n"),
                  (line) => line !== "",
                ),
              ),
            ),
        });
        const running = yield* Effect.forkChild(alloco(argv, env, stdio));
        const sendBytes = (bytes: Uint8Array) => Queue.offer(input, bytes);
        const send = (line: string) => sendBytes(encoder.encode(`${line}\n`));
        const next = Effect.flatMap(Queue.take(output), decodeMessage);
        let id = 0;
        const request = Effect.fn("request")(function* (method: string, params: object = {}) {
          id += 1;
          const line = yield* encodeJson({ jsonrpc: "2.0", id, method, params });
          yield* send(line);
          const answered = yield* next;
          assert.strictEqual(answered.id, id, `answered ${String(answered.id)} to ${method}`);
          return answered;
        });
        const call = Effect.fn("call")(function* (name: string, args: object) {
          const answered = yield* request("tools/call", { name, arguments: args });
          const result = yield* decodeToolResult(answered.result);
          return { ...result, text: result.content[0]?.text ?? "" };
        });
        const close = Effect.andThen(Queue.end(input), Fiber.join(running));

        const initialized = yield* request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "Cli.test", version: "1" },
        });
        assert.deepInclude(initialized.result, {
          serverInfo: { name: "alloco", version: "0.0.0" },
        });
        const { instructions } = yield* decodeInitialized(initialized.result);
        yield* send(`{"jsonrpc":"2.0","method":"notifications/initialized"}`);
        return { send, sendBytes, next, request, call, close, instructions };
      });

      it.effect("speaks JSON-RPC on stdout only: tools, reads, refusals and bad input", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const { project, paper } = yield* signedIn(env);
          const { secret } = yield* viewerToken(env, project);
          const mcp = yield* session({ ...env, ALLOCO_TOKEN: secret });
          const tools = yield* mcp.request("tools/list");
          const listed = yield* decodeToolList(tools.result);

          assert.isFalse(
            Arr.some(listed.tools, ({ name }) => /master|key/iu.test(name)),
            "no tool hands out the master key",
          );
          const overview = yield* mcp.call("alloco_overview", {});
          assert.notStrictEqual(overview.isError, true);
          assert.include(overview.text, '"name":"Fake Games"');

          const unit = yield* mcp.call("alloco_unit_get", { unitId: paper });
          assert.include(unit.text, '"containerPort":25565');

          const status = yield* mcp.call("alloco_node_status", {});
          assert.notStrictEqual(status.isError, true);
          assert.include(status.text, '"engineUp":true');
          const report = yield* mcp.call("alloco_node_health", {});
          assert.isTrue(report.isError);

          const hidden = yield* mcp.call("alloco_unit_get", { unitId: MISSING_UNIT });
          assert.isTrue(hidden.isError);
          const problem = yield* decodeProblem(hidden.text);
          assert.strictEqual(problem.status, 404);

          const invalid = yield* mcp.request("tools/call", {
            name: "alloco_unit_get",
            arguments: { unitId: "paper" },
          });
          assert.strictEqual(errorCode(invalid), -32602);

          // An argument a tool does not take is refused by name, nested too, never echoed.
          const refusedWith = Effect.fn("refusedWith")(function* (name: string, args: object) {
            const answered = yield* mcp.request("tools/call", { name, arguments: args });
            assert.strictEqual(errorCode(answered), -32602, name);
            const message = answered.error?.message ?? "";
            assert.notInclude(message, "s3cret");
            return message;
          });
          const misnamed = yield* refusedWith("alloco_unit_get", {
            unitId: paper,
            unitID: "s3cret",
          });
          assert.include(
            misnamed,
            'Unknown argument: alloco_unit_get accepts unitId\n  at ["unitID"]',
          );
          const nested = yield* refusedWith("alloco_ports_edit", {
            unitId: paper,
            edit: { op: "add", containerPort: 80, protocol: "tcp", htpp: "s3cret" },
          });
          assert.include(nested, '["edit"]["htpp"]');
          // Every object a client sees, nested and in $defs, says it takes nothing else.
          const open = (schema: unknown, at: string): ReadonlyArray<string> => {
            if (Array.isArray(schema)) return schema.flatMap((each, i) => open(each, `${at}/${i}`));
            if (typeof schema !== "object" || schema === null) return [];
            const node: Readonly<Record<string, unknown>> = Object(schema);
            // A record, such as a recipe's values, has no properties: it takes keys of its own.
            const here =
              node["properties"] !== undefined && node["additionalProperties"] !== false
                ? [at]
                : [];
            return [
              ...here,
              ...Object.entries(node).flatMap(([key, value]) => open(value, `${at}/${key}`)),
            ];
          };
          const opened = listed.tools.flatMap((each) => open(each.inputSchema, each.name));
          assert.deepStrictEqual(opened, []);
          assert.isAbove(listed.tools.length, 20);

          yield* mcp.send("this is not json");
          const parse = yield* mcp.next;
          assert.deepStrictEqual(parse.id, null);
          assert.strictEqual(errorCode(parse), -32700);
          const pong = yield* mcp.request("ping");
          assert.deepStrictEqual(pong.result, {});

          const ran = yield* mcp.close;
          assert.strictEqual(ran.code, 0);
        }).pipe(Effect.scoped),
      );

      it.effect("serves an agent token only, unless a person session is opted into loudly", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const anonymous = yield* alloco(["mcp"], env, Stdio.layerTest({}), true);
          assert.strictEqual(anonymous.code, 3);
          assert.strictEqual(anonymous.out, "");
          assert.include(anonymous.err, "alloco auth login --token-file <file>");
          assert.include(anonymous.err, "\n  alloco mcp setup --url <panel-url>\n");
          assert.notInclude(anonymous.err, "\\u{a}");

          yield* signedIn(env);
          const refused = yield* alloco(["mcp"], env);
          assert.strictEqual(refused.code, 3);
          assert.strictEqual(refused.out, "");
          assert.include(refused.err, "requires an agent token");
          assert.include(refused.err, "alloco token mint --name agent");
          assert.include(refused.err, "--unsafe-person-session");

          // An MCP client hears why, and how to get a token, but never how to take the session.
          const client = yield* session(env);
          const why = yield* client.call("alloco_not_connected", {});
          assert.include(why.text, "requires an agent token");
          assert.notInclude(why.text, "--unsafe-person-session");
          const closed = yield* client.close;
          assert.include(closed.err, "--unsafe-person-session");

          const mcp = yield* session(env, ["mcp", "--unsafe-person-session"]);
          const overview = yield* mcp.call("alloco_overview", {});
          assert.notStrictEqual(overview.isError, true);
          const ran = yield* mcp.close;
          assert.strictEqual(ran.code, 0);
          assert.strictEqual(ran.out, "");
          assert.include(ran.err, "warning: alloco mcp is using your personal login");
        }).pipe(Effect.scoped),
      );

      it.effect("serves the same tools and refusals over HTTP at /api/mcp as over stdio", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const { project, paper } = yield* signedIn(env);
          const { secret } = yield* viewerToken(env, project);
          const write = { unitId: paper, path: "/data/same.txt", version: "new", content: "x" };
          const stdio = yield* session({ ...env, ALLOCO_TOKEN: secret });
          const listedStdio = yield* stdio.request("tools/list");
          const refusedStdio = yield* stdio.call("alloco_files_write", write);
          yield* stdio.close;

          const client = yield* HttpClient.HttpClient;
          const origin = yield* Origin;
          let sessionId = "";
          const post = Effect.fn("post")(function* (message: object) {
            const body = yield* encodeJson({ jsonrpc: "2.0", ...message });
            const response = yield* client.execute(
              HttpClientRequest.post(`${origin}/api/mcp`).pipe(
                HttpClientRequest.setHeaders({
                  accept: "application/json, text/event-stream",
                  authorization: `Bearer ${secret}`,
                  ...(sessionId === "" ? {} : { "mcp-session-id": sessionId }),
                }),
                HttpClientRequest.bodyText(body, "application/json"),
              ),
            );
            sessionId = response.headers["mcp-session-id"] ?? sessionId;
            const text = yield* response.text;
            return yield* decodeMessage(text === "" ? "{}" : text);
          });
          yield* post({
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "Cli.test", version: "1" },
            },
          });
          yield* post({ method: "notifications/initialized" });
          const listedHttp = yield* post({ id: 2, method: "tools/list" });
          assert.deepStrictEqual(listedHttp.result, listedStdio.result);
          const called = yield* post({
            id: 3,
            method: "tools/call",
            params: { name: "alloco_files_write", arguments: write },
          });
          const refusedHttp = yield* decodeToolResult(called.result);
          const sameRequest = (text: string) =>
            text.replaceAll(/urn:alloco:request:[0-9a-z]+/gu, "urn:alloco:request:<id>");
          assert.isTrue(refusedHttp.isError);
          assert.strictEqual(
            sameRequest(refusedHttp.content[0]?.text ?? ""),
            sameRequest(refusedStdio.text),
          );
        }).pipe(Effect.scoped, Effect.provide(Client.layer)),
      );

      it.effect("refuses redirects during password login instead of forwarding credentials", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          let stolen = 0;
          const redirector = NodeHttp.createServer((request, response) => {
            if (request.url === "/steal") {
              stolen += 1;
              response.writeHead(200, { "content-type": "application/json" });
              response.end("{}");
              return;
            }
            response.writeHead(307, { location: "/steal" });
            response.end();
          });
          const redirectorPort = yield* Effect.acquireRelease(
            Effect.callback<number>((resume) => {
              redirector.listen(0, "127.0.0.1", () => {
                const address = redirector.address();
                resume(
                  Effect.succeed(
                    typeof address === "object" && address !== null ? address.port : 0,
                  ),
                );
              });
            }),
            () =>
              Effect.callback<void>((resume) => {
                redirector.closeAllConnections();
                redirector.close(() => resume(Effect.void));
              }),
          );

          const ran = yield* alloco(["auth", "login", "--username", "admin"], {
            ...env,
            ALLOCO_PASSWORD: "secret-password",
            ALLOCO_URL: `http://127.0.0.1:${redirectorPort}`,
          });
          assert.strictEqual(ran.code, 1);
          assert.strictEqual(stolen, 0);
        }).pipe(Effect.scoped),
      );
    });
  },
);
