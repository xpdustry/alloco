import { FileMode } from "@alloco/contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Commands from "./Commands.ts";
import * as Credentials from "./Credentials.ts";
import { EXIT, run } from "./Exit.ts";
import * as Settings from "./Settings.ts";
import { node } from "./TestNode.ts";
import { capturing, exitCode } from "./TestOutput.ts";

const STORED = "http://127.0.0.1:4180";

/** `Credentials.resolve` with these flags and this whole environment. */
const resolved = (
  env: Readonly<Record<string, string>>,
  flags: { readonly server?: string; readonly token?: string } = {},
) =>
  Credentials.resolve.pipe(
    Effect.provideService(Settings.Server, Option.fromUndefinedOr(flags.server)),
    Effect.provideService(
      Settings.Token,
      Option.map(Option.fromUndefinedOr(flags.token), Redacted.make),
    ),
    Effect.provideService(Console.Console, capturing().console),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
  );

const shown = (connection: Credentials.Connection) => ({
  server: connection.server.origin,
  credential: Option.match(connection.credential, {
    onNone: () => "none",
    onSome: (held) => `${held.kind}:${Redacted.value(held.secret)}`,
  }),
});

const withStore = Effect.fn("withStore")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-credentials-" });
  const env = { HOME: home };
  return { fs, home, env };
});

describe("cli/api/Credentials", () => {
  it.effect("stores the login under ~/.config/alloco, owner-only, and forgets it", () =>
    Effect.gen(function* () {
      const { fs, home, env } = yield* withStore();
      const write = Credentials.write({
        server: STORED,
        username: "admin",
        credential: { kind: "session", secret: "s3cret" },
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))));
      const at = yield* write;
      assert.strictEqual(at, `${home}/.config/alloco/config.json`);
      const file = yield* fs.stat(at);
      assert.strictEqual(
        FileMode.fromStat(file.mode),
        FileMode.of({ owner: { r: true, w: true } }),
      );
      const dir = yield* fs.stat(`${home}/.config/alloco`);
      assert.strictEqual(
        FileMode.fromStat(dir.mode),
        FileMode.of({ owner: { r: true, w: true, x: true } }),
      );
      const seen1 = yield* resolved(env);
      assert.deepStrictEqual(shown(seen1), {
        server: STORED,
        credential: "session:s3cret",
      });
      yield* Credentials.remove.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
      );
      const kept = yield* fs.exists(at);
      assert.isFalse(kept);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stores the login under APPDATA when HOME is unset, as on Windows", () =>
    Effect.gen(function* () {
      const { fs, home } = yield* withStore();
      const env = { APPDATA: `${home}/AppData/Roaming` };
      const at = yield* Credentials.write({
        server: STORED,
        credential: { kind: "token", secret: "s3cret" },
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))));
      assert.strictEqual(at, `${home}/AppData/Roaming/alloco/config.json`);
      const kept = yield* fs.exists(at);
      assert.isTrue(kept);
      const seen = yield* resolved(env);
      assert.deepStrictEqual(shown(seen), { server: STORED, credential: "token:s3cret" });
      const beside = yield* resolved({ ...env, HOME: `${home}/elsewhere` });
      assert.deepStrictEqual(shown(beside), { server: STORED, credential: "none" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("takes flags over the environment over the stored login", () =>
    Effect.gen(function* () {
      const { env } = yield* withStore();
      const dir = { ...env, XDG_CONFIG_HOME: `${env.HOME}/xdg` };
      yield* Credentials.write({
        server: STORED,
        credential: { kind: "token", secret: "stored" },
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(dir))));
      const fromEnv = { ...dir, ALLOCO_TOKEN: "from-env" };
      const seen2 = yield* resolved(fromEnv);
      assert.deepStrictEqual(shown(seen2), {
        server: STORED,
        credential: "token:from-env",
      });
      const seen3 = yield* resolved(fromEnv, { token: "from-flag" });
      assert.deepStrictEqual(shown(seen3), {
        server: STORED,
        credential: "token:from-flag",
      });
      const seen4 = yield* resolved({ HOME: env.HOME });
      assert.deepStrictEqual(shown(seen4), {
        server: "http://127.0.0.1:4180",
        credential: "none",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sends a stored login only to the node it was made on", () =>
    Effect.gen(function* () {
      const { env } = yield* withStore();
      yield* Credentials.write({
        server: STORED,
        credential: { kind: "session", secret: "s3cret" },
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))));
      const other = { ...env, ALLOCO_URL: "https://alloco.example" };
      const seen5 = yield* resolved(other);
      assert.deepStrictEqual(shown(seen5), {
        server: "https://alloco.example",
        credential: "none",
      });
      const seen6 = yield* resolved(other, { server: `${STORED}/` });
      assert.deepStrictEqual(shown(seen6), {
        server: STORED,
        credential: "session:s3cret",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("says which node a dropped login is for, unless a token was given", () =>
    Effect.gen(function* () {
      const { env } = yield* withStore();
      yield* Credentials.write({
        server: STORED,
        credential: { kind: "session", secret: "s3cret" },
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))));
      const elsewhere = { ...env, ALLOCO_URL: "http://localhost:4180" };
      // Each run holds its own: what one found is never another's.
      const one = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.andThen(effect, Credentials.loginElsewhere).pipe(
          Effect.provideService(Settings.Resolved, {}),
        );
      const dropped = yield* one(resolved(elsewhere));
      assert.deepStrictEqual(
        dropped,
        Option.some(
          "your login is for http://127.0.0.1:4180; this command targets http://localhost:4180; sign in with: alloco auth login --server http://localhost:4180 --username NAME",
        ),
      );
      const later = yield* one(Effect.void);
      assert.isTrue(Option.isNone(later), "a later run");
      yield* resolved(elsewhere);
      const outside = yield* Credentials.loginElsewhere;
      assert.isTrue(Option.isNone(outside), "outside any run");
      const tokenGiven = yield* one(resolved(elsewhere, { token: "tok" }));
      assert.isTrue(Option.isNone(tokenGiven));
      const sameNode = yield* one(resolved(env));
      assert.isTrue(Option.isNone(sameNode));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("advises a person on their own access, and a token on its owner's", () =>
    Effect.gen(function* () {
      const { env } = yield* withStore();
      yield* Credentials.write({
        server: STORED,
        credential: { kind: "session", secret: "s3cret" },
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))));
      const advised = (flags: { readonly token?: string }) =>
        Effect.andThen(
          resolved(env, flags),
          Credentials.adviceOn([{ kind: "permission", permission: "node.orgs", scope: "node" }]),
        ).pipe(Effect.provideService(Settings.Resolved, {}));
      const person = yield* advised({});
      const token = yield* advised({ token: "tok" });
      assert.match(person, /to give them to you\.$/u);
      assert.match(token, /to give them to the owner first\.$/u);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves the note out of a refused auth login, about a password, not the login", () =>
    Effect.gen(function* () {
      const { env } = yield* withStore();
      yield* Credentials.write({
        server: STORED,
        credential: { kind: "session", secret: "s3cret" },
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))));
      const fake = node(() => ({
        status: 401,
        json: { title: "Sign in or use a valid token", status: 401 },
      }));
      const cli = (argv: ReadonlyArray<string>) => {
        const printed = capturing();
        return run(Commands.root([]), argv).pipe(
          Effect.provideService(Console.Console, printed.console),
          Effect.provide([
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({ ...env, ALLOCO_URL: "http://localhost:4180" }),
            ),
            fake.layer,
          ]),
          Effect.exit,
          Effect.map((exit) => ({ code: exitCode(exit), err: printed.err.join("\n") })),
        );
      };
      const login = yield* cli(["auth", "login", "--username", "u", "--password", "wrong"]);
      assert.strictEqual(login.code, EXIT.denied);
      assert.notInclude(login.err, "note:");
      const other = yield* cli(["auth", "whoami"]);
      assert.strictEqual(other.code, EXIT.denied);
      assert.include(
        other.err,
        "  note: your login is for http://127.0.0.1:4180; this command targets http://localhost:4180; sign in with: alloco auth login --server http://localhost:4180 --username NAME",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a server that is not an http(s) URL as bad usage", () =>
    Effect.gen(function* () {
      const { env } = yield* withStore();
      const exits = yield* Effect.forEach(
        ["not a url", "ftp://127.0.0.1"],
        (server) => Effect.exit(resolved(env, { server })),
        { concurrency: 1 },
      );
      for (const exit of exits) {
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.strictEqual(exitCode(exit), EXIT.invalid);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a group/world-writable or symlinked config directory", () =>
    Effect.gen(function* () {
      const { fs, home } = yield* withStore();
      const sharedDir = `${home}/shared`;
      yield* fs.makeDirectory(sharedDir, { recursive: true });
      yield* fs.chmod(sharedDir, 0o777);
      const sharedExit = yield* Credentials.write({
        server: STORED,
        credential: { kind: "token", secret: "s3cret" },
      }).pipe(
        Effect.provideService(Console.Console, capturing().console),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ALLOCO_CONFIG_DIR: sharedDir })),
        ),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(sharedExit));
      if (Exit.isFailure(sharedExit)) assert.strictEqual(exitCode(sharedExit), EXIT.failed);

      const realDir = `${home}/real`;
      const linkDir = `${home}/link`;
      yield* fs.makeDirectory(realDir, { recursive: true, mode: 0o700 });
      yield* fs.symlink(realDir, linkDir);
      const linkExit = yield* Credentials.write({
        server: STORED,
        credential: { kind: "token", secret: "s3cret" },
      }).pipe(
        Effect.provideService(Console.Console, capturing().console),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ALLOCO_CONFIG_DIR: linkDir })),
        ),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(linkExit));
      if (Exit.isFailure(linkExit)) assert.strictEqual(exitCode(linkExit), EXIT.failed);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("cli/api auth logout", () => {
  const signedOut = Effect.fn("signedOut")(function* (
    kind: "session" | "token",
    answer: { readonly status: number; readonly json?: unknown },
  ) {
    const { fs, env } = yield* withStore();
    const at = yield* Credentials.write({
      server: STORED,
      credential: { kind, secret: "stored-secret" },
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))));
    const fake = node(({ method, path }) =>
      method === "POST" && path === "/v1/auth/logout" ? answer : undefined,
    );
    const printed = capturing();
    const exit = yield* run(Commands.root([]), ["auth", "logout"]).pipe(
      Effect.provideService(Console.Console, printed.console),
      // A token given for this run is not the stored login: logout leaves it alone.
      Effect.provide([
        ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ...env, ALLOCO_TOKEN: "other" })),
        fake.layer,
      ]),
      Effect.exit,
    );
    return {
      code: exitCode(exit),
      sent: fake.sent.map(({ method, path }) => `${method} ${path}`),
      bearer: fake.headers.map((sent) => sent["authorization"] ?? sent["cookie"]),
      out: printed.out.join("\n"),
      err: printed.err.join("\n"),
      kept: yield* fs.exists(at),
    };
  });

  it.effect("ends the stored token on its node, as itself, and forgets it", () =>
    Effect.gen(function* () {
      const ended = yield* signedOut("token", { status: 204 });
      assert.strictEqual(ended.code, EXIT.ok);
      assert.deepStrictEqual(ended.sent, ["POST /v1/auth/logout"]);
      assert.deepStrictEqual(ended.bearer, ["Bearer stored-secret"]);
      assert.strictEqual(ended.err, "");
      assert.include(ended.out, "revoked the token, so it stops working everywhere it is used");
      assert.isFalse(ended.kept);
      // One the node no longer takes was over already: nothing to warn about.
      const gone = yield* signedOut("token", {
        status: 401,
        json: { title: "Sign in or use a valid token", status: 401 },
      });
      assert.strictEqual(gone.err, "");
      assert.notInclude(gone.out, "revoked");
      const session = yield* signedOut("session", { status: 204 });
      assert.deepStrictEqual(session.sent, ["POST /v1/auth/logout"]);
      assert.notInclude(session.out, "revoked");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("says when the node could not be reached, and forgets the login anyway", () =>
    Effect.gen(function* () {
      const away = yield* signedOut("token", { status: 0 });
      assert.strictEqual(away.code, EXIT.ok);
      assert.isFalse(away.kept);
      assert.strictEqual(
        away.err,
        `warning: could not reach ${STORED}: the stored token still works until it expires or is revoked in the panel`,
      );
      const refused = yield* signedOut("session", {
        status: 500,
        json: { title: "Internal error", status: 500 },
      });
      assert.strictEqual(
        refused.err,
        `warning: ${STORED} did not end it (HTTP 500): the stored session still works until it expires`,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
