import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as Commands from "./Commands.ts";
import { run } from "./Exit.ts";
import { capturing, exitCode } from "./TestOutput.ts";

const command = Commands.root([]);

/** One run that ends before any call to a node: its exit code and both streams, line by line. */
const alloco = Effect.fn("alloco")(
  function* (argv: ReadonlyArray<string>) {
    const printed = capturing();
    const exit = yield* run(command, argv).pipe(
      Effect.provideService(Console.Console, printed.console),
      Effect.exit,
    );
    return { code: exitCode(exit), out: printed.out, err: printed.err };
  },
  Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp]),
);

describe("cli/api/Usage", () => {
  it.effect("puts a flag back as the argument it is, without the person's other flags", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["unit", "get", "--unit", "unt_k7m4t9", "--json"]);
      assert.strictEqual(ran.code, 2);
      assert.deepStrictEqual(ran.out, []);
      assert.deepStrictEqual(ran.err, [
        "usage: alloco unit get [flags] <unit>",
        "error: unit get takes the unit as an argument, not as --unit",
        "try:   alloco unit get <unit>",
      ]);
    }),
  );

  it.effect("names the root command too", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["--bogus"]);
      assert.strictEqual(ran.code, 2);
      assert.include(ran.err, "error: alloco has no flag --bogus");
    }),
  );

  it.effect("never repeats what was taken for a flag unless it looks like one", () =>
    Effect.gen(function* () {
      const cases = [
        ["variable", "set", "--unit", "unt_k7m4t9", "KEY", "-SECRET_VAL"],
        ["variable", "set", "--unit", "unt_k7m4t9", "KEY", "--TOP_SECRET_123"],
        ["unit", "get", "unt_k7m4t9", "--token", "-SECRET"],
        ["volume", "export", "vol_k7m4t9", "-oSECRET"],
      ];
      for (const argv of cases) {
        const ran = yield* alloco(argv);
        assert.strictEqual(ran.code, 2);
        const err = ran.err.join("\n");
        // `SECRET` alone is what --token takes; any piece of the word typed is not repeated.
        assert.notMatch(err, /-SECRET|SECRET_|_123|oSECRET|-[SECRTO]\b/u, argv.join(" "));
        assert.lengthOf(
          ran.err.filter((line) => line.startsWith("error: unknown flag")),
          1,
          `${argv.join(" ")}: one unknown word, one line`,
        );
      }
      const value = yield* alloco(["variable", "set", "--unit", "unt_k7m4t9", "KEY", "-x"]);
      assert.include(
        value.err,
        "error: unknown flag for variable set (a value that starts with - goes after --)",
      );
      const typo = yield* alloco(["unit", "get", "unt_k7m4t9", "--jsno"]);
      assert.include(typo.err.join("\n"), "error: unit get has no flag --jsno");
    }),
  );

  it.effect("looks for a stray ID up to --, and never past it", () =>
    Effect.gen(function* () {
      const after = yield* alloco(["port", "list", "--json", "unt_k7m4t9"]);
      assert.include(after.err, "error: pass the unit ID as --unit, not as an argument");
      const past = yield* alloco(["port", "list", "--", "--unit", "unt_k7m4t9"]);
      assert.include(past.err, "error: pass the unit ID as --unit, not as an argument");
      assert.notInclude(past.err, "error: one argument too many");
    }),
  );

  it.effect("says a stray unit ID goes in --unit", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["port", "list", "unt_k7m4t9"]);
      assert.strictEqual(ran.code, 2);
      assert.deepStrictEqual(ran.out, []);
      assert.deepStrictEqual(ran.err, [
        "usage: alloco port list [flags]",
        "error: pass the unit ID as --unit, not as an argument",
        "try:   alloco port list --unit UNIT",
      ]);
      const variable = yield* alloco(["variable", "set", "unt_k7m4t9", "TOKEN", "--secret"]);
      assert.strictEqual(variable.code, 2);
      assert.deepStrictEqual(variable.err, [
        "error: pass the unit ID as --unit, not as an argument",
      ]);
    }),
  );

  it.effect("never repeats a stray value, which may be a secret", () =>
    Effect.gen(function* () {
      const ran = yield* alloco([
        "variable",
        "set",
        "--unit",
        "unt_k7m4t9",
        "KEY",
        "hunter2",
        "s3cr3t",
      ]);
      assert.strictEqual(ran.code, 2);
      assert.deepStrictEqual(ran.out, []);
      assert.include(ran.err.join("\n"), "error: one argument too many");
      assert.notInclude(ran.err.join("\n"), "s3cr3t");
      assert.notInclude(ran.err.join("\n"), "hunter2");
      const pair = yield* alloco([
        "backup",
        "policy",
        "create",
        "--org",
        "org_k7m4t9",
        "--name",
        "nightly",
        "--keep",
        "hunter2",
      ]);
      assert.notInclude(pair.err.join("\n"), "hunter2");
      assert.include(pair.err.join("\n"), "invalid --keep: expected KEY=VALUE");
      const typo = yield* alloco(["unti", "list"]);
      assert.notInclude(typo.err.join("\n"), "unti");
      assert.include(typo.err.join("\n"), "did you mean unit?");
    }),
  );

  it.effect("says what an ID looks like and where to find one, not its pattern", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["unit", "delete", "lobby"]);
      assert.strictEqual(ran.code, 2);
      assert.include(
        ran.err,
        "error: <unit>: expected an ID like unt_k7m4t9 (alloco unit list --project …)",
      );
      const flag = yield* alloco(["unit", "list", "--project", "survival"]);
      assert.include(
        flag.err,
        "error: --project: expected an ID like prj_k7m4t9 (alloco project list)",
      );
      assert.notInclude(flag.err.join("\n"), "RegExp");
      // No noun from the help text, which is not always "X ID (…)".
      const own = yield* alloco(["variable", "set", "--unit", "x", "KEY"]);
      assert.include(
        own.err,
        "error: --unit: expected an ID like unt_k7m4t9 (alloco unit list --project …)",
      );
      const port = yield* alloco(["port", "add", "--unit", "unt_k7m4t9", "x"]);
      assert.include(port.err, "error: <container-port>: Expected a finite number");
      const published = yield* alloco(["port", "edit", "prt_k7m4t9", "--host-port", "99999"]);
      assert.include(published.err, "error: --host-port: Expected a value between 1 and 65535");
      const stale = yield* alloco(["unit", "edit", "unt_k7m4t9", "--cpu", "1", "--revision", "0"]);
      assert.include(stale.err, "error: --revision: Expected a value greater than or equal to 1");
      const key = yield* alloco(["variable", "set", "--unit", "unt_k7m4t9", "A=1"]);
      assert.notInclude(key.err.join("\n"), "_k7m4t9", "a variable name is no ID");
      assert.include(
        key.err,
        "error: <key>: Expected a variable name: up to 128 letters, digits and _, not starting with a digit",
      );
    }),
  );

  it.effect("says in help what a flag takes, and only what it needs", () =>
    Effect.gen(function* () {
      const history = yield* alloco(["history", "list", "--help"]);
      assert.include(history.out.join("\n"), "Pagination cursor (aud_...)");
      const claim = yield* alloco(["domain", "claim", "--help"]);
      assert.notInclude(claim.out.join("\n"), "(required)");
      const create = yield* alloco(["unit", "create", "--help"]);
      assert.include(create.out.join("\n"), "EXAMPLES");
    }),
  );

  it.effect("opens help with a guide for agents whose every command exists", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["--help"]);
      assert.strictEqual(ran.code, 0);
      const help = ran.out.join("\n");
      assert.include(help, "For agents:");
      assert.isBelow(help.indexOf("For agents:"), help.indexOf("USAGE"));
      const named = Arr.filterMap(help.split("\n"), (line) => {
        const words = /^ {2}alloco ((?:[a-z][a-z-]* ?)+)/u.exec(line)?.[1];
        return words === undefined ? Result.failVoid : Result.succeed(words.trim().split(" "));
      });
      assert.isAtLeast(named.length, 6);
      for (const words of named) {
        const own = yield* alloco([...words, "--help"]);
        assert.strictEqual(own.code, 0, Arr.join(words, " "));
      }
    }),
  );

  it.effect("leaves --help as it was", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["unit", "get", "--help"]);
      assert.strictEqual(ran.code, 0);
      assert.deepStrictEqual(ran.err, []);
      assert.include(ran.out.join("\n"), "USAGE");
    }),
  );
});
