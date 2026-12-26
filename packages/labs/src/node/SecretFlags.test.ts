/** No flag of any command takes a secret as its value: `Input.secretFlags` names where one is. */
import * as Cli from "@alloco/server/app/Cli.ts";
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { CliOutput, Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { ran } from "#TestOffline.ts";

const SECRET_WORD = /(?:^|-)(?:password|passphrase|secret|token|credential|bearer|key)(?:-|$)/u;

/** Says where the secret is, not what it is. */
const SOURCE = /-(?:file|env)$/u;

const NOT_SECRET: Readonly<Record<string, string>> = {
  "access-key-id": "S3's public half of a key pair",
  "secret-arg": "takes a name or NAME=@FILE; SecretInputs.test.ts holds it to refusing NAME=VALUE",
};

const paths = (
  parent: Command.Command.Any,
  prefix: ReadonlyArray<string>,
): ReadonlyArray<ReadonlyArray<string>> => [
  prefix,
  ...Arr.flatMap(parent.subcommands, (group) =>
    Arr.flatMap(group.commands, (child) => paths(child, [...prefix, child.name])),
  ),
];

/** Each flag that takes a value, as `command --flag`, read from every command's own help. */
const valueFlags = Effect.gen(function* () {
  const found = new Map<string, string>();
  const presenter: CliOutput.Presenter = {
    present: (event) =>
      Effect.sync(() => {
        if (event._tag !== "Help") return;
        const { flags, globalFlags = [], inheritedFlags = [] } = event.helpDoc;
        for (const flag of [...flags, ...inheritedFlags, ...globalFlags]) {
          if (flag.type === "boolean") continue;
          found.set(`${event.commandPath.join(" ")} --${flag.name}`, flag.name);
        }
      }),
  };
  yield* Effect.forEach(
    paths(Cli.command, []),
    (path) =>
      Command.runWith(Cli.command, { version: "0" })([...path, "--help"]).pipe(
        Effect.provideService(CliOutput.Presenter, presenter),
      ),
    { concurrency: 1, discard: true },
  );
  return found;
}).pipe(Effect.provide([BunServices.layer, BunHttpClient.layer]));

const SECRET = "hunter2abc";
const id = (prefix: string) => `${prefix}_01m83gn9e8ef7bz15dxksj99sv`;
const S3 = "--endpoint https://s3.test --region r --bucket bucket --access-key-id AKIA".split(" ");
const BUILD =
  `build create --project ${id("prj")} --ref main --repository https://github.com/a/b --secret-arg`.split(
    " ",
  );
const RECIPE = ["recipe", "test", "r.yaml", "--image", "alloco:1", "--set"];

/** A run of each command that reads a secret, up to the flags that say where it is. */
const READERS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "auth login --password": ["--username", "ada"],
  "auth login --token": [],
  "invite accept --code": [],
  "invite preview --code": [],
  "integration create --credential": ["--org", id("org"), "--name", "x", "--kind", "git"],
  "integration update --credential": [id("int")],
  "people create --password": ["--username", "bob"],
  "people reset-password --password": [id("per")],
  "recover fetch-db --secret-access-key": S3,
  "recover reset-password --password": ["--data-dir", "/nonexistent", "--username", "ada"],
  "system backups offsite set --secret-access-key": S3,
  "system docker-hub set --token": ["--username", "bob"],
  "system master-key export --password": ["--show"],
  "system master-key verify --key": [],
  "system settings set --otlp-headers": [],
  "variable set --value": ["--unit", id("unt"), "KEY"],
};

describe("CLI flags", () => {
  it.effect("never repeat a secret typed where its file, variable or name goes", () =>
    Effect.gen(function* () {
      const flags = yield* valueFlags;
      const readers = Arr.filterMap([...flags.keys()], (where) => {
        const reader = where.replace(/^alloco (.*)-file$/u, "$1");
        return flags.has(`alloco ${reader}-env`) ? Result.succeed(reader) : Result.failVoid;
      });
      assert.deepStrictEqual(readers.toSorted(), Object.keys(READERS).toSorted());
      const runs = [
        ...Arr.flatMap(Object.entries(READERS), ([reader, rest]) => {
          const [words = "", flag = ""] = reader.split(" --");
          return Arr.map(["file", "env"], (source) => [
            ...words.split(" "),
            ...rest,
            `--${flag}-${source}`,
            SECRET,
          ]);
        }),
        [...BUILD, SECRET],
        [...BUILD, `NAME=@${SECRET}`],
        [...BUILD, `${SECRET}=`],
        [...BUILD, SECRET, "--secret-arg", SECRET],
        [...RECIPE, SECRET],
        ["variable", "set", "--unit", id("unt"), "--dotenv", SECRET],
        ["unit", "exec", id("unt"), "--env", SECRET, "--", "true"],
      ];
      for (const argv of runs) {
        const run = yield* ran(Cli.run(argv), undefined, {
          ALLOCO_URL: "http://127.0.0.1:9",
          ALLOCO_CONFIG_DIR: "/nonexistent",
          ALLOCO_TOKEN: "x",
        });
        const line = argv.join(" ");
        assert.strictEqual(run.code, 2, `${line}\n${run.err}`);
        assert.notInclude(`${run.out}${run.err}`, SECRET, line);
        const flag = argv.findLast((word) => /^--[a-z]/u.test(word)) ?? "";
        assert.include(run.err, flag, line);
      }
    }),
  );

  it.effect("never take a raw secret", () =>
    Effect.gen(function* () {
      const flags = yield* valueFlags;
      assert.isTrue(flags.has("alloco system docker-hub set --token-file"), "reads real help");
      const raw = Arr.filter(
        [...flags],
        ([, name]) => SECRET_WORD.test(name) && !SOURCE.test(name) && !(name in NOT_SECRET),
      );
      assert.deepStrictEqual(
        Arr.map(raw, ([where]) => where),
        [],
        "take the secret with Input.secretFlags instead",
      );
    }),
  );
});
