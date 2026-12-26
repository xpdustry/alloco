/** No flag of any command takes a secret as its value: `Input.secretFlags` names where one is. */
import { command } from "@alloco/server/app/Cli.ts";
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { CliOutput, Command } from "effect/cli";
import * as Effect from "effect/Effect";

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
    paths(command, []),
    (path) =>
      Command.runWith(command, { version: "0" })([...path, "--help"]).pipe(
        Effect.provideService(CliOutput.Presenter, presenter),
      ),
    { concurrency: 1, discard: true },
  );
  return found;
}).pipe(Effect.provide([BunServices.layer, BunHttpClient.layer]));

describe("CLI flags", () => {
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
