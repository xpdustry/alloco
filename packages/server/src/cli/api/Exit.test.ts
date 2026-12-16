import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Argument, Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Runtime from "effect/Runtime";

import { CliExit, EXIT, endsOnInterrupt, interrupt, ofStatus, run, teardown } from "./Exit.ts";
import { exitCode } from "./TestOutput.ts";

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
