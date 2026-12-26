/** Secrets reach the CLI by file, environment, stdin or not at all, never as an argument. */
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, PROJECT, REPOSITORY, UNIT } from "./TestApi.ts";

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
    node(({ method, path }) => {
      if (path !== VARIABLES) return undefined;
      return method === "GET"
        ? { status: 200, json: { cursor: CURSOR, variables: [variable("TAKEN", 7)] } }
        : { status: 200, json: [variable("TAKEN", 7), variable("FRESH", 1)] };
    });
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

  it.effect("replaces an existing variable only when given its revision", () =>
    Effect.gen(function* () {
      const fake = holding();
      const refused = yield* alloco([...SET, "TAKEN", "--generate"], fake);
      assert.strictEqual(refused.code, EXIT.conflict);
      assert.include(
        refused.err,
        "error: TAKEN already exists. To replace its value for good, pass --revision 7",
      );
      assert.deepStrictEqual(posted(fake), []);
      const chosen = yield* alloco([...SET, "TAKEN", "--generate", "--revision", "7"], fake);
      assert.strictEqual(chosen.code, EXIT.ok, chosen.err.join("\n"));
      assert.deepStrictEqual(posted(fake), [
        { edits: [{ op: "generate", key: "TAKEN", revision: 7 }] },
      ]);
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
      const exec = ["unit", "exec", UNIT, "--env", "PGPASSWORD", "--env", "A=", "--", "true"];
      yield* alloco(exec, fake, { env: { PGPASSWORD: SECRET } });
      assert.deepNestedInclude(fake.sent[0]?.body, {
        env: [
          { key: "PGPASSWORD", value: SECRET },
          { key: "A", value: "" },
        ],
      });
    }),
  );
});
