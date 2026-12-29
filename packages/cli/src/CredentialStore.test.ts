import { FileMode, SESSION_COOKIE } from "@alloco/contract";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { EXIT } from "./CliErrors.ts";
import * as Settings from "./CliSettings.ts";
import * as Credentials from "./CredentialStore.ts";
import { alloco, type Answer, CURSOR, node } from "./TestApi.ts";

const STORED = "http://127.0.0.1:4180";
type Env = Readonly<Record<string, string>>;

const within = <A, E, R>(env: Env, effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)));

const login = (kind: "session" | "token", secret = "stored"): Credentials.Stored => ({
  server: STORED,
  credential: { kind, secret: Redacted.make(secret) },
});

const resolved = (env: Env, server?: string) =>
  within(env, Credentials.resolve).pipe(
    Effect.provideService(Settings.Server, Option.fromUndefinedOr(server)),
    Effect.map(({ server: used, credential }) => [
      used.origin,
      Option.getOrUndefined(Option.map(credential, ({ secret }) => Redacted.value(secret))),
    ]),
  );

const withHome = Effect.fn("withHome")(function* (stored?: Credentials.Stored) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-credentials-" });
  const env = { HOME: home };
  if (stored !== undefined) yield* within(env, Credentials.write(stored));
  return { fs, home, env };
});

const modeOf = Effect.fn("modeOf")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const { mode } = yield* fs.stat(path);
  return FileMode.toOctal(FileMode.fromStat(mode));
});

describe("the stored login", () => {
  it.effect("is for its owner alone, also in a directory that was open to others", () =>
    Effect.gen(function* () {
      const { fs, home, env } = yield* withHome();
      yield* fs.makeDirectory(`${home}/.config/alloco`, { recursive: true, mode: 0o777 });
      const at = yield* within(env, Credentials.write(login("session")));
      assert.strictEqual(at, `${home}/.config/alloco/config.json`);
      const modes = [yield* modeOf(at), yield* modeOf(`${home}/.config/alloco`)];
      assert.deepStrictEqual(modes, ["0600", "0700"]);
      const files = yield* fs.readDirectory(`${home}/.config/alloco`);
      assert.deepStrictEqual(files, ["config.json"]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("is not written through a link", () =>
    Effect.gen(function* () {
      const { fs, home, env } = yield* withHome();
      yield* fs.makeDirectory(`${home}/.config`);
      yield* fs.symlink(home, `${home}/.config/alloco`);
      const refused = yield* Effect.exit(within(env, Credentials.write(login("session"))));
      assert.isTrue(refused._tag === "Failure");
      const isStored = yield* fs.exists(`${home}/config.json`);
      assert.isFalse(isStored);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  const refusesDirectory = Effect.fnUntraced(function* (dir: string) {
    const env = { ALLOCO_CONFIG_DIR: dir };
    const refused = yield* Effect.flip(within(env, Credentials.write(login("session"))));
    assert.propertyVal(refused, "_tag", "CliExit");
  });

  it.effect(
    "is not written in a directory of another user",
    () => refusesDirectory("/usr").pipe(Effect.provide(BunServices.layer)),
    { tags: ["unprivileged"] },
  );

  it.effect(
    "is not written in a directory of another user, even by root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-credentials-" });
        yield* fs.chown(dir, 1003, 1003);
        yield* refusesDirectory(dir);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    { tags: ["root"] },
  );

  it.effect("goes only to the node it was made on, after flags and the environment", () =>
    Effect.gen(function* () {
      const { env } = yield* withHome(login("session"));
      const other = "https://alloco.example";
      const seen = [
        yield* resolved(env),
        yield* resolved({ ...env, ALLOCO_TOKEN: "from-env" }),
        yield* resolved({ ...env, ALLOCO_URL: other }),
        yield* resolved({ ...env, ALLOCO_URL: other }, `${STORED}/`),
      ];
      assert.deepStrictEqual(seen, [
        [STORED, "stored"],
        [STORED, "from-env"],
        [other, undefined],
        [STORED, "stored"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

it.effect("a token that is not one line without spaces is refused before anything is sent", () =>
  Effect.gen(function* () {
    for (const token of ["two\nlines", "with space", "café"]) {
      const ran = yield* alloco(
        ["org", "list"],
        node(() => me("tok_k7m4t9")),
        { token },
      );
      assert.deepStrictEqual([ran.code, ran.sent], [EXIT.invalid, []], token);
      assert.include(ran.err[0], "ALLOCO_TOKEN: a token is one line without spaces");
      assert.notInclude(ran.err.join("\n"), token);
    }
  }),
);

const me = (tokenId: string | null): Answer => ({
  status: 200,
  json: {
    cursor: CURSOR,
    person: { id: "per_k7m4t9", username: "ada" },
    sessionId: tokenId === null ? "ses_k7m4t9" : null,
    tokenId,
    followsOwner: false,
    node: [],
    organisations: [],
    pins: { projects: [], files: [] },
  },
});

describe("auth", () => {
  const signedIn = Effect.fn("signedIn")(function* (
    argv: ReadonlyArray<string>,
    options: { readonly stdin?: string; readonly env?: Env; readonly token?: string | null },
    answer: Answer = me("tok_k7m4t9"),
  ) {
    const { fs, home } = yield* withHome();
    const fake = node(() => answer);
    const ran = yield* alloco(["auth", ...argv], fake, {
      token: null,
      ...options,
      env: { ALLOCO_CONFIG_DIR: `${home}/alloco`, ...options.env },
    });
    const file = `${home}/alloco/config.json`;
    const stored = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
    return { ...ran, headers: fake.headers, stored };
  });

  it.effect("login checks a token and stores it, from a file or ALLOCO_TOKEN", () =>
    Effect.gen(function* () {
      const file = yield* signedIn(["login", "--token-file", "-"], { stdin: "abc\n" });
      assert.strictEqual(file.code, EXIT.ok, file.err.join("\n"));
      assert.strictEqual(file.headers[0]?.["authorization"], "Bearer abc");
      assert.include(file.stored, `"kind":"token","secret":"abc"`);
      const env = yield* signedIn(["login"], { token: "def" });
      assert.include(env.stored, `"def"`);
      const none = yield* signedIn(["login"], {});
      assert.deepStrictEqual([none.code, none.stored], [EXIT.invalid, ""]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("login stores nothing the node refused, and says when another token wins", () =>
    Effect.gen(function* () {
      const refused = yield* signedIn(
        ["login", "--token-file", "-"],
        { stdin: "abc" },
        {
          status: 401,
          json: { type: "about:blank", title: "Sign in", status: 401 },
        },
      );
      assert.deepStrictEqual([refused.code, refused.stored], [EXIT.denied, ""]);
      const shadowed = yield* signedIn(["login", "--token-file", "-"], {
        stdin: "abc",
        token: "other",
      });
      assert.include(shadowed.err.join("\n"), "overrides the login just stored");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("logout ends the login on its own node, forgets it anyway, and prints no secret", () =>
    Effect.gen(function* () {
      const { fs, home, env } = yield* withHome(login("session", "s3cret"));
      const fake = node(() => ({ status: 0 }));
      const ran = yield* alloco(["auth", "logout"], fake, {
        env: { ...env, ALLOCO_CONFIG_DIR: `${home}/.config/alloco`, ALLOCO_URL: "http://other" },
      });
      assert.strictEqual(ran.code, EXIT.ok);
      assert.strictEqual(fake.headers[0]?.["cookie"], `${SESSION_COOKIE}=s3cret`);
      assert.strictEqual(fake.headers[0]?.["origin"], STORED);
      assert.include(ran.err[0], "did not end the session");
      assert.notInclude([...ran.out, ...ran.err].join("\n"), "s3cret");
      const isStored = yield* fs.exists(`${home}/.config/alloco/config.json`);
      assert.isFalse(isStored);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("a 401 says which node the login left out is for", () =>
    Effect.gen(function* () {
      const { home } = yield* withHome(login("session"));
      const fake = node(() => ({
        status: 401,
        json: { type: "about:blank", title: "Sign in", status: 401 },
      }));
      const ran = yield* alloco(["org", "list"], fake, {
        token: null,
        env: { ALLOCO_CONFIG_DIR: `${home}/.config/alloco`, ALLOCO_URL: "http://localhost:4180" },
      });
      assert.include(ran.err.join("\n"), `your login is for ${STORED}`);
      assert.isUndefined(fake.headers[0]?.["cookie"]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
