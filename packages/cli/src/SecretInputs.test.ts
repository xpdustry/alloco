/** Secrets reach the CLI by file, environment, stdin or not at all, never as an argument. */
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, parsed, PROJECT, REPOSITORY, UNIT } from "./TestApi.ts";

const SECRET = "hunter2abc";
const PERSON = "per_01m83gn9e8ef7bz15dxksj99sv";
const VARIABLES = `/v1/units/${UNIT}/variables`;

const BUILD_CREATE = [
  "build",
  "create",
  "--project",
  PROJECT,
  "--repository",
  REPOSITORY,
  "--ref",
  "main",
];

const silent = () => node(() => undefined);

const me = () =>
  node(({ path }) =>
    path === "/v1/me"
      ? {
          status: 200,
          json: {
            cursor: CURSOR,
            person: { id: PERSON, username: "ada" },
            sessionId: null,
            tokenId: "tok_01m83gn9e8ef7bz15dxksj99sv",
            followsOwner: true,
            node: [],
            organisations: [],
            pins: { projects: [], files: [] },
            memberships: [],
          },
        }
      : undefined,
  );

describe("raw secrets in arguments", () => {
  it.effect("are refused before any request, naming the right way and never the value", () =>
    Effect.gen(function* () {
      const gone = "Set ALLOCO_TOKEN, or store the token once";
      const password = "Pass --password-file (- for stdin) or --password-env";
      const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
        [["--token", SECRET, "auth", "whoami"], gone],
        [[`--token=${SECRET}`, "auth", "whoami"], gone],
        [["auth", "whoami", "--token", SECRET], gone],
        [["auth", "login", "--token", SECRET], "Pass --token-file (- for stdin) or --token-env"],
        [["auth", "login", "--username", "ada", "--password", SECRET], password],
        [["auth", "login", "--username", "ada", `--password=${SECRET}`], password],
        [["people", "create", "--username", "bob", "--password", SECRET], password],
        [["people", "reset-password", PERSON, "--password", SECRET], password],
        [["people", "create", "--username", "bob", "--password-stdin"], "--password-file -"],
        [["variable", "set", "--unit", UNIT, "KEY", SECRET, "--secret"], "pass --generate"],
        [["variable", "set", "--unit", UNIT, "KEY", SECRET, "--generate"], "pass no value"],
        [
          [...BUILD_CREATE, "--secret-arg", `NPM_TOKEN=${SECRET}`],
          "Pass NAME to read $NAME, or NAME=@FILE",
        ],
      ];
      for (const [argv, instead] of cases) {
        const fake = silent();
        const ran = yield* alloco(argv, fake);
        const said = [...ran.out, ...ran.err].join("\n");
        assert.strictEqual(ran.code, EXIT.invalid, argv.join(" "));
        assert.include(said, instead, argv.join(" "));
        assert.notInclude(said, SECRET, argv.join(" "));
        assert.deepStrictEqual(fake.sent, [], argv.join(" "));
      }
    }),
  );
});

describe("auth login", () => {
  it.effect("stores the token a file or variable gives, or else the one in ALLOCO_TOKEN", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const given = [
        { flags: ["--token-file", "-"], stdin: `${SECRET}\n`, env: {} },
        { flags: ["--token-env", "MINE"], stdin: "", env: { MINE: SECRET } },
        { flags: [], stdin: "", env: { ALLOCO_TOKEN: SECRET } },
      ];
      for (const [at, { flags, stdin, env }] of given.entries()) {
        const fake = me();
        const home = `${dir}/${at}`;
        const ran = yield* alloco(["auth", "login", ...flags], fake, {
          stdin,
          env: { ...env, ALLOCO_CONFIG_DIR: home },
        });
        assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
        assert.notInclude([...ran.out, ...ran.err].join("\n"), SECRET);
        assert.strictEqual(fake.headers[0]?.["authorization"], `Bearer ${SECRET}`);
        const stored = yield* fs.readFileString(`${home}/config.json`);
        assert.include(stored, SECRET);
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("sends the password a file gives, over ALLOCO_PASSWORD", () =>
    Effect.gen(function* () {
      const env = { ALLOCO_PASSWORD: "from-the-env" };
      const login = ["auth", "login", "--username", "ada"];
      const fake = silent();
      yield* alloco([...login, "--password-file", "-"], fake, { stdin: `${SECRET}\n`, env });
      yield* alloco(login, fake, { env });
      assert.deepStrictEqual(
        fake.sent.map(({ body }) => body),
        [
          { username: "ada", password: SECRET },
          { username: "ada", password: "from-the-env" },
        ],
      );
    }),
  );

  it.effect("refuses a mix of password and token instead of ignoring one", () =>
    Effect.gen(function* () {
      const env = { MINE: SECRET, ALLOCO_PASSWORD: "from-the-env" };
      const fake = silent();
      for (const argv of [
        ["auth", "login", "--password-env", "MINE"],
        ["auth", "login", "--username", "ada", "--token-env", "MINE"],
      ]) {
        const ran = yield* alloco(argv, fake, { env });
        assert.strictEqual(ran.code, EXIT.invalid, argv.join(" "));
      }
      assert.deepStrictEqual(fake.sent, []);
    }),
  );

  it.effect("does not rewrite the stored token when given none", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const config = `${home}/config.json`;
      const stored = `{"server":"http://127.0.0.1:4180","credential":{"kind":"token","secret":"${SECRET}"}}`;
      yield* fs.writeFileString(config, stored);
      const fake = me();
      const ran = yield* alloco(["auth", "login"], fake, {
        env: { ALLOCO_CONFIG_DIR: home },
        token: null,
      });
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err.join("\n"), "--token-file");
      const kept = yield* fs.readFileString(config);
      assert.strictEqual(kept, stored);
      assert.deepStrictEqual(fake.sent, []);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("warns when ALLOCO_TOKEN wins over the token just stored, and only then", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const env = { ALLOCO_CONFIG_DIR: yield* fs.makeTempDirectoryScoped() };
      const login = (token: string) =>
        alloco(["auth", "login", "--token-file", "-"], me(), { stdin: SECRET, env, token });
      const beaten = yield* login("another");
      assert.include(beaten.err.join("\n"), "warning: ");
      const same = yield* login(SECRET);
      assert.deepStrictEqual(same.err, []);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("says what is wrong with a token or password no node would take", () =>
    Effect.gen(function* () {
      const fake = silent();
      const token = yield* alloco(["auth", "login", "--token-file", "-"], fake, {
        stdin: `${SECRET}\n${SECRET}\n`,
      });
      assert.strictEqual(token.code, EXIT.invalid);
      assert.include(
        token.err,
        "error: --token-file or --token-env: a token is one line without spaces",
      );
      const long = yield* alloco(
        ["auth", "login", "--username", "ada", "--password-file", "-"],
        fake,
        { stdin: "x".repeat(1025) },
      );
      assert.strictEqual(long.code, EXIT.invalid);
      assert.include(long.err, "error: the password must be 1 to 1024 characters");
      assert.deepStrictEqual(fake.sent, []);
    }),
  );
});

describe("ALLOCO_TOKEN", () => {
  it.effect("is refused when set but empty, never replaced by the stored login", () =>
    Effect.gen(function* () {
      const fake = me();
      const ran = yield* alloco(["auth", "whoami"], fake, { token: "" });
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(
        ran.err,
        "error: ALLOCO_TOKEN is set but empty. Set it to a token, or unset it",
      );
      assert.deepStrictEqual(fake.sent, []);
    }),
  );
});

describe("variable set --generate", () => {
  const variable = (key: string, revision: number) => ({
    id: "var_01m83gn9e8ef7bz15dxksj99sv",
    key,
    kind: "secret",
    value: null,
    revision,
    createdAt: "2026-12-06T12:00:00.000Z",
  });
  const holding = () =>
    node(({ method, path }) =>
      method === "POST" && path === VARIABLES
        ? { status: 200, json: [variable("TAKEN", 7), variable("FRESH", 1)] }
        : undefined,
    );
  const posted = (fake: ReturnType<typeof holding>) =>
    fake.sent.filter(({ method }) => method === "POST").map(({ body }) => body);
  const SET = ["variable", "set", "--unit", UNIT];

  it.effect("asks the node for a new secret, holding no value itself", () =>
    Effect.gen(function* () {
      const fake = holding();
      const ran = yield* alloco([...SET, "FRESH", "--generate"], fake);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      const longer = yield* alloco([...SET, "FRESH", "--generate", "--length", "64"], fake);
      assert.strictEqual(longer.code, EXIT.ok, longer.err.join("\n"));
      assert.deepStrictEqual(posted(fake), [
        { edits: [{ op: "generate", key: "FRESH", revision: null }] },
        { edits: [{ op: "generate", key: "FRESH", length: 64, revision: null }] },
      ]);
    }),
  );

  it.effect("replaces a variable at the revision given, and passes on the node's refusal", () =>
    Effect.gen(function* () {
      const fake = holding();
      const chosen = yield* alloco([...SET, "TAKEN", "--generate", "--revision", "7"], fake);
      assert.strictEqual(chosen.code, EXIT.ok, chosen.err.join("\n"));
      assert.deepStrictEqual(posted(fake), [
        { edits: [{ op: "generate", key: "TAKEN", revision: 7 }] },
      ]);
      const detail = "TAKEN already exists at revision 7. To replace it, send that revision.";
      const taken = node(() => ({
        status: 409,
        json: { title: "Conflict", status: 409, code: "stale_revision", detail },
      }));
      const refused = yield* alloco([...SET, "TAKEN", "--generate", "--json"], taken);
      assert.strictEqual(refused.code, EXIT.conflict);
      assert.deepStrictEqual(refused.err, []);
      const answer = yield* parsed(refused.out.join("\n"));
      assert.nestedPropertyVal(answer, "error.detail", detail);
    }),
  );

  it.effect("refuses other sources beside it, a bad length, and a length without it", () =>
    Effect.gen(function* () {
      const fake = holding();
      for (const rest of [
        ["FRESH", "--generate", "--value-file", "-"],
        ["FRESH", "--generate", "--value-env", "HOME"],
        ["--generate", "--dotenv", "-"],
        ["--generate"],
        ["FRESH", "--generate", "--length", "15"],
        ["FRESH", "--generate", "--length", "257"],
        ["FRESH", "value", "--length", "20"],
      ]) {
        const ran = yield* alloco([...SET, ...rest], fake, { stdin: "x" });
        assert.strictEqual(ran.code, EXIT.invalid, rest.join(" "));
      }
      assert.deepStrictEqual(fake.sent, []);
    }),
  );
});

describe("unit exec --env", () => {
  it.effect("reads KEY alone from the environment", () =>
    Effect.gen(function* () {
      const fake = silent();
      const exec = [
        "unit",
        "exec",
        UNIT,
        "--env",
        "PGPASSWORD",
        "--env",
        "A=",
        "--env",
        "EMPTY",
        "--",
        "true",
      ];
      yield* alloco(exec, fake, { env: { PGPASSWORD: SECRET, EMPTY: "" } });
      assert.deepNestedInclude(fake.sent[0]?.body, {
        env: [
          { key: "PGPASSWORD", value: SECRET },
          { key: "A", value: "" },
          { key: "EMPTY", value: "" },
        ],
      });
    }),
  );
});
