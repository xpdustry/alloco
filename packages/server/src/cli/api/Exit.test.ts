import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Argument, Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import {
  CliExit,
  EXIT,
  endsOnInterrupt,
  interrupt,
  invalidInput,
  ofStatus,
  run,
  stop,
  teardown,
} from "./Exit.ts";
import { capturing, exitCode } from "./TestOutput.ts";

/** What `effect` printed on stderr, line by line. */
const stderrOf = Effect.fn("stderrOf")(function* <A, E>(effect: Effect.Effect<A, E>) {
  const printed = capturing();
  yield* Effect.exit(Effect.provideService(effect, Console.Console, printed.console));
  return printed.err;
});

const RefusedPort = Schema.Struct({
  protocol: Schema.Literals(["tcp", "udp"]),
  path: Schema.String.check(Schema.makeFilter((path) => `bad path ${path}`)),
});
const decodeRefusedPort = Schema.decodeUnknownEffect(RefusedPort);

const greet = Command.make("greet", { code: Argument.Int("code") }, ({ code }) =>
  code === 0 ? Effect.void : CliExit.make({ code }),
);

describe("cli/api/Exit", () => {
  it.each([
    [200, EXIT.ok],
    [201, EXIT.ok],
    [204, EXIT.ok],
    [202, EXIT.ok],
    [400, EXIT.invalid],
    [413, EXIT.invalid],
    [421, EXIT.invalid],
    [422, EXIT.invalid],
    [401, EXIT.denied],
    [403, EXIT.denied],
    [404, EXIT.notFound],
    [409, EXIT.conflict],
    [429, EXIT.failed],
    [500, EXIT.failed],
    [503, EXIT.failed],
  ] as const)("HTTP %i exits %i", (status, code) => {
    assert.strictEqual(ofStatus(status), code);
  });

  it("carries its code to the runtime, already reported", () => {
    const stopped = CliExit.make({ code: EXIT.conflict });
    assert.strictEqual(Runtime.getErrorExitCode(stopped), EXIT.conflict);
    assert.isFalse(Runtime.getErrorReported(stopped));
  });

  it.effect("ends help and success 0, bad usage 2, and a stop with its own code", () =>
    Effect.gen(function* () {
      const exits = yield* Effect.forEach(
        [["--help"], ["0"], ["not-a-number"], [], ["6"]],
        (argv) => Effect.exit(run(greet, argv)),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(exits.map(exitCode), [0, 0, 2, 2, 6]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("breaks the lines alloco wrote, and none a quoted name carries", () =>
    Effect.gen(function* () {
      const err = yield* stderrOf(
        stop(EXIT.denied, ["error: no token.", "  alloco mcp setup", 'name: "a\nerror: forged"']),
      );
      assert.deepStrictEqual(err, [
        "error: no token.",
        "  alloco mcp setup",
        'name: "a\\u{a}error: forged"',
      ]);
    }),
  );

  it.effect("puts each thing a schema refused, and where, on lines of their own", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        decodeRefusedPort(
          { protocol: "http", path: "a\nerror: forged" },
          {
            errors: "all",
          },
        ),
      );
      const err = yield* stderrOf(invalidInput("edit.json", refused));
      assert.deepStrictEqual(err, [
        'error: edit.json: Expected "tcp" | "udp"',
        '  at ["protocol"]',
        "error: bad path a\\u{a}error: forged",
        '  at ["path"]',
      ]);
    }),
  );

  it.effect("exits 130 on Ctrl-C, and 0 once the command is one Ctrl-C ends", () =>
    Effect.gen(function* () {
      const codes: Array<number> = [];
      // Test files may share a process, and another may have run such a command before.
      interrupt.ends = false;
      const interrupted = Exit.interrupt(1);
      teardown(interrupted, (code) => codes.push(code));
      yield* endsOnInterrupt;
      teardown(interrupted, (code) => codes.push(code));
      teardown(Exit.fail(CliExit.make({ code: EXIT.denied })), (code) => codes.push(code));
      assert.deepStrictEqual(codes, [130, 0, EXIT.denied]);
    }),
  );
});
