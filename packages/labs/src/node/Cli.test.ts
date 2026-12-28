/**
 * `alloco` end to end: the unified CLI and its MCP server against the seeded fake node, over
 * real loopback HTTP, the way a person, a script or an agent drives it.
 */
import * as NodeHttp from "node:http";

import * as Render from "@alloco/cli/CliRender.ts";
import { capturing, exitCode, watched } from "@alloco/cli/TestOutput.ts";
import {
  Access,
  Catalog,
  FileMode,
  Runtime,
  System,
  TokenExtension,
  VERSION,
} from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import { archive, entry } from "@alloco/runtime/engine/TestTar.ts";
import * as ForwardStream from "@alloco/server/api/ForwardStream.ts";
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
import * as TestClock from "effect/testing/TestClock";

import * as FakeNode from "#FakeNode.ts";

/** Where the file's fake node listens, once it booted. */
const Origin = Context.Reference<string>("alloco/app/Cli.test/Origin", { defaultValue: () => "" });

/** In place of the fake engine's container, a real service can listen here. */
const UnitPort = Context.Reference<number>("alloco/app/Cli.test/UnitPort", {
  defaultValue: () => 0,
});

const UPDATE_DELAY = Duration.millis(400);

/** A seeded fake node on its own loopback port. */
const node = Layer.effect(
  Origin,
  Effect.gen(function* () {
    const port = yield* freePort;
    const dataDir = yield* FakeNode.tempDataDir;
    const unitPort = yield* UnitPort;
    yield* Layer.build(
      FakeNode.layer({ port, dataDir, panelDir: dataDir, slow: UPDATE_DELAY }).pipe(
        Layer.provide(
          Layer.succeed(ForwardStream.Dial, () => ForwardStream.dialNet("127.0.0.1", unitPort)),
        ),
      ),
    );
    return `http://127.0.0.1:${port}`;
  }),
).pipe(Layer.provideMerge(Layer.effect(UnitPort, freePort)), Layer.provide(TestStore.platform));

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

const Accepted = Schema.Struct({ operationId: Schema.String });
const decodeUtf8Read = Schema.decodeUnknownEffect(
  Schema.Struct({ encoding: Schema.Literal("utf8"), content: Schema.String }),
);

const orgs = answer(Access.OrganisationList);
const projects = answer(Catalog.ProjectList);
const units = answer(Catalog.UnitList);
const minted = answer(Access.AgentTokenCreated);
const people = answer(System.PersonList);
const person = answer(System.Person);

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

// Keep the updater on a private clock. It must still be running for the second start,
// and a failure must not leave the shared node refusing writes.
layer(node.pipe(Layer.provideMerge(TestStore.platform)), { buildPerTest: true })(
  "app/Cli update",
  (it) => {
    it.effect("checks for a release, starts the update, and refuses a second one", () =>
      Effect.gen(function* () {
        const env = yield* environment();
        yield* expect(3, ["system", "update", "status"], env);
        yield* signedIn(env);

        const human = yield* expect(0, ["system", "update", "status"], env);
        assert.match(human.out, new RegExp(`^version: +${VERSION}$`, "mu"));
        assert.match(human.out, /^self-update: +supported$/mu);
        const checked = yield* answer(System.SystemUpdateStatus)(
          ["system", "update", "check"],
          env,
        );
        const release = checked.available?.version ?? "";
        assert.notStrictEqual(release, VERSION);
        assert.isFalse(checked.available?.upToDate);
        const shown = yield* expect(0, ["system", "update", "status"], env);
        assert.match(
          shown.out,
          new RegExp(`^latest release: +${release} \\(newer\\), checked `, "mu"),
        );
        const started = yield* answer(System.SystemUpdateStarted)(
          ["system", "update", "start"],
          env,
        );
        assert.strictEqual(started.targetVersion, release);
        const running = yield* answer(System.SystemUpdateStatus)(
          ["system", "update", "status"],
          env,
        );
        assert.isTrue(running.inProgress);
        assert.strictEqual(running.record?.updateId, started.updateId);
        const refused = yield* expect(5, ["system", "update", "start"], env);
        assert.include(refused.err, "already");
        yield* TestClock.adjust(UPDATE_DELAY);
        const settled = yield* answer(System.SystemUpdateStatus)(
          ["system", "update", "status"],
          env,
        );
        assert.strictEqual(settled.record?.stage, "done");
      }).pipe(Effect.scoped),
    );
  },
);

layer(node.pipe(Layer.provideMerge(TestStore.platform)), { excludeTestServices: true })(
  "app/Cli volume import",
  (it) => {
    it.effect("streams an archive with its length and waits for the volume restore", () =>
      Effect.gen(function* () {
        const env = yield* environment();
        const { project } = yield* signedIn(env);
        const { volumes } = yield* answer(Runtime.VolumeList)(
          ["volume", "list", "--project", project],
          env,
        );
        const [world] = volumes;
        assert.isDefined(world);
        const fs = yield* FileSystem.FileSystem;
        const path = `${env["HOME"]}/world.tar`;
        yield* fs.writeFile(
          path,
          archive(entry({ name: "level.dat", content: new Uint8Array(256 * 1024) })),
        );
        const { operation } = yield* answer(Schema.Struct({ operation: Runtime.Operation }))(
          ["volume", "import", world.id, path, "--replace", "--keep-stopped"],
          env,
        );
        assert.strictEqual(operation.kind, "volume.restore");
        assert.strictEqual(operation.state, "done");
      }).pipe(Effect.scoped),
    );
  },
);

layer(node.pipe(Layer.provideMerge(TestStore.platform)), { excludeTestServices: true })(
  "app/Cli",
  (it) => {
    describe("alloco over /v1", () => {
      it.effect("answers health without a credential and exits 3 on a read without one", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const health = yield* expect(0, ["health"], env);
          assert.match(health.out, /^alloco \S+: ok$/u);
          const refused = yield* expect(3, ["org", "list"], env);
          assert.match(refused.err, /\(401\)/u);
          const wire = yield* expect(3, ["org", "list", "--json"], env);
          const problem = yield* decodeJson(wire.out);
          // The answer also names its request, as `instance`.
          assert.containSubset(problem, {
            error: {
              type: "https://alloco.dev/problems/unauthenticated",
              status: 401,
              title: "Sign in or use a valid token",
            },
          });
        }).pipe(Effect.scoped),
      );

      it.effect("requires a password without a terminal and accepts ALLOCO_PASSWORD", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const login = ["auth", "login", "--username", "admin"];
          const missing = yield* expect(2, login, env);
          assert.include(missing.err, "ALLOCO_PASSWORD");
          const result = yield* expect(0, login, { ...env, ALLOCO_PASSWORD: "alloco-fake-admin" });
          assert.include(result.out, "signed in as admin");
          assert.notInclude(result.out + result.err, "alloco-fake-admin");
        }).pipe(Effect.scoped),
      );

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
          assert.match(whoami.out, /person: +admin/u);
          const table = yield* expect(0, ["unit", "list", "--project", seeded.project], env);
          assert.match(table.out, /^UNIT +NAME +KIND +STATE +READY +LIMITS$/mu);
          // Limits as the table writes them: another row edits paper's on the file's shared node.
          assert.match(
            table.out,
            /paper +game +running \(wants running\) +(?:yes|no) +\d+ mCPU, \d+ [MG]iB$/mu,
          );
          const volumes = yield* expect(0, ["volume", "list", "--project", seeded.project], env);
          assert.match(volumes.out, /world +2 GiB +1000:1000 +paper/u);

          const badId = yield* expect(2, ["unit", "get", "paper"], env);
          assert.include(badId.err, "<unit>: expected an ID like unt_k7m4t9");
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

      it.effect("forwards concurrent HTTP requests with their original Host and Origin", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const { paper } = yield* signedIn(env);
          const port = yield* UnitPort;
          const local = yield* freePort;
          // Neither request can finish until both connections have reached the service.
          const replies: Array<() => void> = [];
          const service = NodeHttp.createServer((request, response) => {
            const { host, origin } = request.headers;
            replies.push(() => response.end(`${request.url} ${host} ${origin}`));
            if (replies.length === 2) for (const reply of replies) reply();
          });
          yield* Effect.acquireRelease(
            Effect.callback<void>((resume) => {
              service.listen(port, "127.0.0.1", () => resume(Effect.void));
            }),
            () =>
              Effect.sync(() => {
                service.closeAllConnections();
                service.close();
              }),
          );
          const printed = watched();
          const running = yield* Effect.forkChild(
            alloco(["unit", "forward", paper, `${local}:25565`], env, undefined, false, printed),
          );
          yield* Effect.raceFirst(
            printed.until((line) => line === "press Ctrl-C to stop"),
            Effect.flatMap(Fiber.join(running), (ran) => Effect.die(ran.err)),
          );
          const client = yield* HttpClient.HttpClient;
          const origin = `http://127.0.0.1:${local}`;
          yield* Effect.forEach(
            ["/one", "/two"],
            (path) =>
              Effect.gen(function* () {
                const response = yield* client.get(origin + path, {
                  headers: { origin, connection: "close" },
                });
                const body = yield* response.text;
                assert.strictEqual(body, `${path} 127.0.0.1:${local} ${origin}`);
              }),
            { concurrency: 2 },
          );
          yield* Fiber.interrupt(running);
        }).pipe(Effect.scoped, Effect.provide(Client.layer)),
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
          assert.match(restarted.out, /^restart: unt_\S+ is /u);
          const sent = yield* answer(Schema.Struct({ seq: Schema.Int }))(
            ["unit", "console", "send", paper, "say", "hello", "there"],
            env,
          );
          const output = yield* expect(
            0,
            ["unit", "console", "output", paper, "--after", String(sent.seq - 1)],
            env,
          );
          assert.include(output.out, `${sent.seq} > say hello there`);
        }).pipe(Effect.scoped),
      );

      it.effect("says which running server a variable waits on a restart for", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const { paper } = yield* signedIn(env);
          const set = yield* expect(0, ["variable", "set", "--unit", paper, "E1_NOTE", "on"], env);
          assert.include(set.err, `note: restart to apply: alloco unit restart ${paper}`);
          const shown = yield* expect(0, ["unit", "get", paper], env);
          assert.match(shown.out, /^pending restart: +variables$/mu);
          const json = yield* expect(
            0,
            ["variable", "set", "--unit", paper, "E1_NOTE", "off", "--json"],
            env,
          );
          assert.strictEqual(json.err, "");
          yield* expect(0, ["variable", "delete", "--unit", paper, "E1_NOTE"], env);
        }).pipe(Effect.scoped),
      );

      it.effect(
        "edits a server from a file and runs its recipe, the operation readable after",
        () =>
          Effect.gen(function* () {
            const env = yield* environment();
            const fs = yield* FileSystem.FileSystem;
            const { paper } = yield* signedIn(env);
            const current = yield* answer(Catalog.UnitSnapshot)(["unit", "get", paper], env);
            const file = `${env["HOME"]}/edit.json`;
            yield* fs.writeFileString(
              file,
              `{"revision":${current.unit.revision},"limits":{"cpuMillis":700,"memoryMiB":512,"pidsLimit":256}}`,
            );
            const edited = yield* answer(Catalog.UnitChange)(["unit", "edit", paper, file], env);
            assert.strictEqual(edited.unit.limits.cpuMillis, 700);
            const stale = yield* expect(5, ["unit", "edit", paper, file], env);
            assert.match(stale.err, /code: stale_revision/u);

            const accepted = yield* answer(Accepted)(["unit", "install", paper], env);
            const read = yield* expect(0, ["operation", "get", accepted.operationId], env);
            assert.include(read.out, `operation: ${accepted.operationId}`);
            yield* expect(0, ["operation", "log", accepted.operationId], env);

            yield* fs.writeFileString(file, `{"limits":{"cpuMillis":700}}`);
            const invalid = yield* expect(2, ["unit", "edit", paper, file], env);
            assert.include(invalid.err, file);
          }).pipe(Effect.scoped),
      );

      it.effect("refuses a token what it lacks with a link, and runs once its owner adds it", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const { project, paper } = yield* signedIn(env);
          const { token, secret } = yield* viewerToken(env, project);
          const asToken = { ...env, ALLOCO_TOKEN: secret };

          const read = yield* expect(0, ["unit", "get", paper], asToken);
          assert.include(read.out, "name:     paper");

          const forward = yield* expect(3, ["unit", "forward", paper, "25565"], asToken);
          assert.deepStrictEqual(extensionOf(linkIn(forward.err), token.id), [
            `network.forward:${paper}`,
          ]);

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
          assert.include(widened.out, `project:${project}=viewer, power.control:${paper}`);
          const restarted = yield* expect(0, ["unit", "restart", paper], asToken);
          assert.match(restarted.out, /^restart: /u);

          const shown = yield* expect(0, ["token", "show", token.id], env);
          assert.include(shown.out, `power.control:${paper}`);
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

      it.effect(
        "reads the full node report on a node.read grant, and points others at status",
        () =>
          Effect.gen(function* () {
            const env = yield* environment();
            const { project } = yield* signedIn(env);
            const tenant = yield* viewerToken(env, project);
            const asTenant = { ...env, ALLOCO_TOKEN: tenant.secret };
            const refused = yield* expect(3, ["health", "node"], asTenant);
            assert.include(
              refused.err,
              "missing: “View node health, logs and activity” (node.read) on the node",
            );
            assert.include(refused.err, "alloco health status");
            assert.deepStrictEqual(extensionOf(linkIn(refused.err), tenant.token.id), [
              "node.read",
            ]);
            const status = yield* expect(0, ["health", "status"], asTenant);
            assert.include(status.out, "engine:      up");

            const reader = yield* minted(
              ["token", "mint", "--name", "ops", "--grant", "node.read", "--expires-at", "30d"],
              env,
            );
            assert.deepStrictEqual(reader.token.grants, [
              { scope: Access.NODE_SCOPE, permission: "node.read" },
            ]);
            const asReader = { ...env, ALLOCO_TOKEN: reader.secret };
            const report = yield* expect(0, ["health", "node"], asReader);
            assert.include(report.out, "readiness");
            const org = yield* expect(
              3,
              [
                "org",
                "create",
                "--name",
                "friends",
                "--cpu-millis",
                "unlimited",
                "--memory-mib",
                "unlimited",
                "--disk-mib",
                "unlimited",
              ],
              asReader,
            );
            assert.include(
              org.err,
              "missing: “Create organisations, set budgets and ports” (node.orgs) on the node",
            );
          }).pipe(Effect.scoped),
      );

      it.effect("manages people, never echoing a password, and keeps the last node admin", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          yield* signedIn(env);
          const PASSWORD = "bobs-first-password";
          const NEXT = "bobs-second-password";
          const withStdin = (line: string) =>
            Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(`${line}\n`)) });
          /** A run that must succeed, the password it was handed printed nowhere. */
          const quietly = Effect.fn("quietly")(function* (
            argv: ReadonlyArray<string>,
            as: Readonly<Record<string, string>>,
            stdin = "",
          ) {
            const ran = yield* alloco(argv, as, withStdin(stdin));
            assert.strictEqual(ran.code, 0, `alloco ${Arr.join(argv, " ")}\n${ran.err}`);
            for (const secret of [PASSWORD, NEXT]) {
              assert.notInclude(ran.out, secret);
              assert.notInclude(ran.err, secret);
            }
            return ran;
          });

          const listed = yield* people(["people", "list"], env);
          const admin = Arr.findFirst(listed.people, (person) => person.username === "admin");
          if (admin._tag === "None") return assert.fail("the fake node seeds its admin");
          const adminId = admin.value.id;
          const adminRole = admin.value.nodeMembership;
          assert.strictEqual(adminRole?.roleId, Access.NODE_ADMIN_ROLE_ID);
          const demoted = yield* expect(
            5,
            ["member", "update", adminRole?.id ?? "", "--role", "node viewer"],
            env,
          );
          assert.match(demoted.err, /code: last_node_admin/u);
          const disabled = yield* expect(5, ["people", "update", adminId, "--disable"], env);
          assert.match(disabled.err, /code: last_node_admin/u);
          yield* expect(2, ["people", "update", adminId], env);

          const created = yield* quietly(
            ["people", "create", "--username", "bob", "--password-file", "-"],
            env,
            PASSWORD,
          );
          assert.match(created.out, /^PERSON +USERNAME +NODE ROLE +DISABLED +SESSIONS +CREATED$/mu);
          assert.match(created.out, /^per_\S+ +bob +- +no +0 /mu);
          yield* expect(2, ["people", "create", "--username", "carol", "--password-env", "NEW"], {
            ...env,
            NEW: "shortsecret",
          });
          const carol = yield* person(
            ["people", "create", "--username", "carol", "--password-env", "NEW"],
            { ...env, NEW: PASSWORD },
          );
          assert.deepInclude(carol, { username: "carol", nodeMembership: null, disabled: false });

          const all = yield* people(["people", "list"], env);
          const bob = Arr.findFirst(all.people, (each) => each.username === "bob");
          if (bob._tag === "None") return assert.fail("bob was created");
          const bobId = bob.value.id;
          const granted = yield* answer(Access.Membership)(
            ["member", "grant", bobId, "node admin", "--node"],
            env,
          );
          assert.deepInclude(granted, { scope: "node", roleId: Access.NODE_ADMIN_ROLE_ID });
          const promoted = yield* people(["people", "list"], env);
          assert.isTrue(
            promoted.people.some(
              (each) =>
                each.id === bobId && each.nodeMembership?.roleId === Access.NODE_ADMIN_ROLE_ID,
            ),
          );
          const off = yield* person(["people", "update", bobId, "--disable"], env);
          assert.isTrue(off.disabled, "another active node admin remains");
          const on = yield* person(["people", "update", bobId, "--enable"], env);
          assert.isFalse(on.disabled);
          yield* expect(0, ["member", "remove", granted.id], env);

          yield* expect(
            2,
            ["people", "reset-password", bobId, "--password-env", "NEW", "--password-file", "-"],
            { ...env, NEW: NEXT },
          );
          const reset = yield* quietly(
            ["people", "reset-password", bobId, "--password-file", "-", "--json"],
            env,
            NEXT,
          );
          const resetJson = yield* decodeJson(reset.out);
          assert.deepStrictEqual(resetJson, { ok: true, personId: bobId });

          const asBob = yield* environment();
          yield* quietly(["auth", "login", "--username", "bob"], {
            ...asBob,
            ALLOCO_PASSWORD: NEXT,
          });
          const seen = yield* people(["people", "list"], env);
          assert.isTrue(
            seen.people.some((each) => each.id === bobId && each.activeSessionCount === 1),
          );
          const revoked = yield* expect(0, ["people", "revoke-sessions", bobId], env);
          assert.strictEqual(revoked.out, `revoked all sessions for ${bobId}`);
          yield* expect(3, ["auth", "whoami"], asBob);
          yield* expect(0, ["auth", "login", "--username", "bob"], {
            ...asBob,
            ALLOCO_PASSWORD: NEXT,
          });
          const notAdmin = yield* expect(3, ["people", "list"], asBob);
          assert.include(
            notAdmin.err,
            "missing: “View accounts, members, roles and invites” (members.read) on the node",
          );
        }).pipe(Effect.scoped),
      );

      it.effect("reads the node's own status and keeps alloco.db backups", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          yield* expect(3, ["system", "status"], env);
          yield* signedIn(env);

          const human = yield* expect(0, ["system", "status"], env);
          assert.match(human.out, /^version: +\S+$/mu);
          assert.match(human.out, /^uptime: +\d+[dhms]/mu);
          assert.match(human.out, /^gateway container: +\S+/mu);
          const status = yield* answer(System.SystemStatus)(["system", "status"], env);
          assert.strictEqual(status.version, VERSION);

          const made = yield* answer(System.SystemBackup)(["system", "backups", "create"], env);
          assert.strictEqual(made.kind, "manual");
          assert.match(made.sha256, /^[0-9a-f]{64}$/u);
          const listed = yield* answer(System.SystemBackupList)(["system", "backups", "list"], env);
          assert.strictEqual(listed.backups[0]?.id, made.id);
          const table = yield* expect(0, ["system", "backups", "list"], env);
          assert.match(table.out, /^BACKUP +KIND +SIZE +SHA-256 +CREATED$/mu);
          assert.include(table.out, `${made.id}  manual`);
          const after = yield* answer(System.SystemStatus)(["system", "status"], env);
          assert.strictEqual(after.lastBackup?.id, made.id);

          yield* expect(2, ["system", "backups", "delete", "bak_01m83gn9e8ef7bz15dxksj99sv"], env);
          const deleted = yield* expect(0, ["system", "backups", "delete", made.id], env);
          assert.strictEqual(deleted.out, `deleted ${made.id}`);
          yield* expect(4, ["system", "backups", "delete", made.id], env);
        }).pipe(Effect.scoped),
      );

      it.effect("reads alerts and the start settings, and changes the settings once", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          yield* expect(3, ["alert", "list"], env);
          yield* signedIn(env);

          const none = yield* expect(0, ["alert", "list"], env);
          assert.strictEqual(none.out.trim(), "no open alerts");
          yield* expect(4, ["alert", "resolve", "alr_01m83gn9e8ef7bz15dxksj99sv"], env);

          const starts = yield* expect(0, ["system", "starts", "get"], env);
          assert.match(starts.out, /^max concurrent starts: +4$/mu);
          assert.match(starts.out, /^ready timeout: +5m$/mu);
          const set = yield* expect(
            0,
            ["system", "starts", "set", "--max-concurrent-starts", "2", "--ready-timeout", "10m"],
            env,
          );
          assert.match(set.out, /^max concurrent starts: +2$/mu);
          assert.match(set.out, /^revision: +2$/mu);
          const read = yield* answer(System.RevisedStartSettings)(["system", "starts", "get"], env);
          assert.deepStrictEqual(read, {
            maxConcurrentStarts: 2,
            readyTimeoutSeconds: 600,
            revision: 2,
          });
        }).pipe(Effect.scoped),
      );

      it.effect("checks recipe YAML without saving it, and drafts a recipe from a server", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const fs = yield* FileSystem.FileSystem;
          const { paper } = yield* signedIn(env);
          const file = `${env["HOME"]}/recipe.yaml`;
          const yaml = [
            "slug: db",
            "name: Database",
            "kind: app",
            "runtime: { image: postgres:18, user: { uid: 999, gid: 999 } }",
            "readiness: { type: tcp, port: 5432 }",
            "",
          ].join("\n");
          yield* fs.writeFileString(file, yaml);
          const fine = yield* expect(0, ["recipe", "check", file], env);
          assert.strictEqual(fine.out.trim(), "ok");
          yield* fs.writeFileString(file, yaml.replace("port: 5432", "port: 0"));
          const refused = yield* expect(2, ["recipe", "check", file], env);
          assert.include(refused.out, "readiness.port: Expected a value between 1 and 65535");
          assert.include(refused.err, "the node would refuse this recipe");
          const listed = yield* expect(0, ["recipe", "list"], env);
          assert.notInclude(listed.out, "Database", "a check saves nothing");

          const draft = yield* expect(0, ["unit", "recipe-draft", paper], env);
          assert.match(draft.out, /^slug: paper$/mu);
          assert.match(draft.out, /^# left out: Its recipe's install steps/mu);
          assert.match(draft.out, /^# copied as written, review it: The command\.$/mu);
          yield* expect(0, ["unit", "edit", paper, "--memory", "12M"], env);
          const small = yield* expect(0, ["unit", "recipe-draft", paper], env);
          assert.match(small.out, /^# to fix before saving: limits\.memoryMiB: Expected a value/mu);
        }).pipe(Effect.scoped),
      );

      it.effect("keeps the offline recipe test under the same root and exit codes", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const help = yield* expect(0, ["recipe", "test", "--help"], env);
          assert.strictEqual(help.err, "");
          yield* expect(2, ["recipe", "test"], env);
          yield* expect(2, ["no-such-command"], env);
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
      const Denied = Schema.fromJsonString(
        Schema.Struct({
          status: Schema.Int,
          hint: Schema.String,
          missing: Schema.Array(Access.MissingRight),
          extendUrl: Schema.String,
        }),
      );
      const decodeDenied = Schema.decodeUnknownEffect(Denied);
      const decodeUrl = Schema.decodeUnknownEffect(Schema.Struct({ url: Schema.String }));
      const decodeChanged = Schema.decodeUnknownEffect(
        Schema.Struct({ result: Schema.Unknown, next: Schema.optionalKey(Schema.String) }),
      );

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
          // A refusal names what is missing: a check before every change only doubles each write.
          assert.include(mcp.instructions, "alloco_overview");
          assert.notInclude(mcp.instructions, "alloco_capabilities_check before");

          const tools = yield* mcp.request("tools/list");
          const listed = yield* decodeToolList(tools.result);
          const names = Arr.map(listed.tools, (tool) => tool.name);
          assert.includeMembers(names, [
            "alloco_overview",
            "alloco_unit_power",
            "alloco_unit_create",
            "alloco_operation_cancel",
            "alloco_notifications_get",
            "alloco_capabilities_check",
            "alloco_people_list",
            "alloco_roles_list",
            "alloco_token_extend_url",
            "alloco_managed_files_list",
            "alloco_managed_file_get",
            "alloco_managed_files_edit",
          ]);
          assert.strictEqual(names.length, 92);
          assert.isFalse(
            Arr.some(listed.tools, ({ name }) => /master|key/iu.test(name)),
            "no tool hands out the master key",
          );
          const changing = Arr.filter(listed.tools, (tool) => !tool.annotations.readOnlyHint);
          assert.isFalse(Arr.some(listed.tools, (tool) => /\bapproval/iu.test(tool.description)));
          assert.includeMembers(
            Arr.map(changing, (tool) => tool.name),
            [
              "alloco_member_grant",
              "alloco_invite_create",
              "alloco_unit_power",
              "alloco_files_write",
              "alloco_unit_edit",
              "alloco_managed_files_edit",
            ],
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
          assert.include((yield* decodeProblem(report.text)).hint, "alloco_node_status");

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
          const none = yield* refusedWith("alloco_overview", { verbose: "s3cret" });
          assert.include(
            none,
            'Unknown argument: alloco_overview does not accept any arguments\n  at ["verbose"]',
          );
          const nested = yield* refusedWith("alloco_ports_edit", {
            unitId: paper,
            edit: { op: "add", containerPort: 80, protocol: "tcp", htpp: "s3cret" },
          });
          assert.include(nested, '["edit"]["htpp"]');
          const listing = yield* mcp.request("tools/list");
          const listedTools = yield* decodeToolList(listing.result);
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
          const opened = listedTools.tools.flatMap((each) => open(each.inputSchema, each.name));
          assert.deepStrictEqual(opened, []);
          assert.isAbove(listedTools.tools.length, 60);

          yield* mcp.send("this is not json");
          const parse = yield* mcp.next;
          assert.deepStrictEqual(parse.id, null);
          assert.strictEqual(errorCode(parse), -32700);
          yield* mcp.sendBytes(Uint8Array.of(0xff, 0x0a));
          const notUtf8 = yield* mcp.next;
          assert.strictEqual(errorCode(notUtf8), -32700);
          yield* mcp.send("null");
          const notMessage = yield* mcp.next;
          assert.deepStrictEqual(notMessage.id, null);
          assert.strictEqual(errorCode(notMessage), -32600);
          const pong = yield* mcp.request("ping");
          assert.deepStrictEqual(pong.result, {});

          const ran = yield* mcp.close;
          assert.strictEqual(ran.code, 0);
        }).pipe(Effect.scoped),
      );

      it.effect(
        "MCP files_write is refused with a link, then writes a UTF-8 BOM that round trips",
        () =>
          Effect.gen(function* () {
            const env = yield* environment();
            const { project, paper } = yield* signedIn(env);
            const { token, secret } = yield* viewerToken(env, project);
            const mcp = yield* session({ ...env, ALLOCO_TOKEN: secret });

            const bomContent = "\uFEFFhello-bom\n";
            const write = {
              unitId: paper,
              path: "/data/bom.txt",
              version: "new",
              content: bomContent,
            };
            const asked = yield* mcp.call("alloco_files_write", write);
            assert.isTrue(asked.isError);
            const denied = yield* decodeDenied(asked.text);
            assert.strictEqual(denied.status, 403);
            assert.include(denied.hint, "extendUrl");
            const additions = extensionOf(denied.extendUrl, token.id);
            assert.isNotEmpty(additions);

            const built = yield* mcp.call("alloco_token_extend_url", {
              add: additions,
              reason: "write bom.txt",
            });
            assert.notStrictEqual(built.isError, true);
            const { url } = yield* decodeUrl(built.structuredContent);
            assert.deepStrictEqual(extensionOf(url, token.id), additions);

            yield* expect(
              0,
              [
                "token",
                "update",
                token.id,
                "--grant",
                `project:${project}=viewer`,
                ...Arr.flatMap(additions, (addition) => ["--grant", addition]),
              ],
              env,
            );
            const retried = yield* mcp.call("alloco_files_write", write);
            assert.notStrictEqual(retried.isError, true, retried.text);
            yield* decodeChanged(retried.structuredContent);

            const readBack = yield* mcp.call("alloco_files_read", {
              unitId: paper,
              path: "/data/bom.txt",
            });
            assert.notStrictEqual(readBack.isError, true);
            const decoded = yield* decodeUtf8Read(readBack.structuredContent);
            assert.strictEqual(decoded.content, bomContent);

            const ran = yield* mcp.close;
            assert.strictEqual(ran.code, 0);
            assert.strictEqual(ran.out, "");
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

      it.effect("says in `next` which running server a change waits on a restart for", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const { paper } = yield* signedIn(env);
          const mcp = yield* session(env, ["mcp", "--unsafe-person-session"]);
          const set = yield* mcp.call("alloco_variables_edit", {
            unitId: paper,
            edits: [{ op: "set", key: "E1_NEXT", kind: "value", value: "on", revision: null }],
          });
          const changed = yield* decodeChanged(set.structuredContent);
          assert.strictEqual(
            changed.next,
            `Saved. Restart to apply pending variables: ${paper} (paper), with alloco_unit_power, action restart.`,
          );
          const made = yield* mcp.call("alloco_variables_edit", {
            unitId: paper,
            edits: [{ op: "generate", key: "E1_SECRET", length: 48, revision: null }],
          });
          const answered = yield* encodeJson(made);
          const revealed = yield* expect(
            0,
            ["variable", "reveal", "--unit", paper, "E1_SECRET"],
            env,
          );
          assert.match(revealed.out, /^[A-Za-z0-9]{48}$/u);
          assert.include(answered, "E1_SECRET");
          assert.notInclude(answered, revealed.out);
          assert.include(answered, "Restart to apply pending variables");
          yield* mcp.close;
          yield* expect(0, ["variable", "delete", "--unit", paper, "E1_NEXT"], env);
          yield* expect(0, ["variable", "delete", "--unit", paper, "E1_SECRET"], env);
        }).pipe(Effect.scoped),
      );

      it.effect("serves the same tools and refusals over HTTP at /v1/mcp as over stdio", () =>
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
              HttpClientRequest.post(`${origin}/v1/mcp`).pipe(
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

      it.effect("answers an MCP client without a token with one tool saying why", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const mcp = yield* session(env);
          const tools = yield* mcp.request("tools/list");
          const listed = yield* decodeToolList(tools.result);
          assert.deepStrictEqual(
            Arr.map(listed.tools, (tool) => tool.name),
            ["alloco_not_connected"],
          );
          assert.include(listed.tools[0]?.description ?? "", "needs an agent token");
          const why = yield* mcp.call("alloco_not_connected", {});
          assert.include(why.text, "alloco mcp setup --url <panel-url>");
          const ran = yield* mcp.close;
          assert.strictEqual(ran.code, 3);
          assert.include(ran.err, "error: alloco mcp needs an agent token");
        }).pipe(Effect.scoped),
      );

      it.effect("routes malformed config startup failures to stderr with clean stdout", () =>
        Effect.gen(function* () {
          const env = yield* environment();
          const fs = yield* FileSystem.FileSystem;
          const configDir = env["ALLOCO_CONFIG_DIR"] ?? "";
          yield* fs.makeDirectory(configDir, { recursive: true, mode: 0o700 });
          yield* fs.writeFileString(`${configDir}/config.json`, "{");

          const health = yield* alloco(["health", "--json"], env);
          assert.strictEqual(health.code, 1);
          assert.strictEqual(health.out, "");
          assert.include(health.err, "error:");

          const mcp = yield* alloco(["mcp"], env);
          assert.strictEqual(mcp.code, 1);
          assert.strictEqual(mcp.out, "");
          assert.include(mcp.err, "error:");
        }).pipe(Effect.scoped),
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
