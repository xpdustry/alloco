import * as Schema from "effect/Schema";

import { Bytes } from "./Scalars.ts";

const { MiB } = Bytes;
import { VariableKey } from "./Catalog.ts";

export const EXEC_MARKER = "ALLOCO_EXEC_ID";

export const EXEC_BOUNDS = {
  args: 256,
  argChars: 32_768,
  env: 64,
  perUnit: 2,
  perNode: 8,
  timeoutMs: { min: 1_000, default: 60_000, max: 600_000 },
  outputBytes: { min: 1_024, max: MiB },
} as const;

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

export const ExecRequest = Schema.Struct({
  cmd: Schema.Array(Schema.String.check(Schema.isMaxLength(EXEC_BOUNDS.argChars)))
    .check(
      Schema.isMinLength(1),
      Schema.isMaxLength(EXEC_BOUNDS.args),
      Schema.makeFilter((cmd) => (cmd[0] === "" ? "the program must not be empty" : undefined)),
    )
    .annotate({
      description:
        "Program and arguments executed directly without a shell. Wrap in `sh -c` for pipes or redirections.",
    }),
  workdir: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^\/[^\0]*$/u), Schema.isMaxLength(4096)).annotate({
      description:
        "Absolute working directory inside the container. Defaults to the container working directory.",
    }),
  ),
  env: Schema.optionalKey(
    Schema.Array(Schema.Struct({ key: VariableKey, value: Schema.String }))
      .check(Schema.isMaxLength(EXEC_BOUNDS.env))
      .annotate({
        description:
          "Extra environment variables added for this command. `ALLOCO_EXEC_ID` is reserved.",
      }),
  ),
  timeoutMs: Schema.optionalKey(
    between(EXEC_BOUNDS.timeoutMs.min, EXEC_BOUNDS.timeoutMs.max).annotate({
      description: `Maximum execution time in milliseconds (default ${EXEC_BOUNDS.timeoutMs.default}). On timeout, alloco stops reading output and attempts to terminate the process.`,
    }),
  ),
  maxOutputBytes: Schema.optionalKey(
    between(EXEC_BOUNDS.outputBytes.min, EXEC_BOUNDS.outputBytes.max).annotate({
      description: `Maximum bytes retained for stdout and for stderr (default and max ${EXEC_BOUNDS.outputBytes.max}). Extra output is discarded.`,
    }),
  ),
}).annotate({
  identifier: "ExecRequest",
  description:
    "Executes one command inside a running unit container as the unit's user, with no TTY or stdin. Limited to 2 concurrent commands per unit and 8 per node; exceeding the limit returns `exec_limit`.",
});
export type ExecRequest = typeof ExecRequest.Type;

export const ExecResult = Schema.Struct({
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  stdout: Schema.String,
  stderr: Schema.String,
  stdoutTruncated: Schema.Boolean,
  stderrTruncated: Schema.Boolean,
  killed: Schema.Boolean.annotate({
    description:
      "True when alloco confirmed a timed-out command exited. Termination locates processes by `ALLOCO_EXEC_ID` using `/bin/sh`, `tr`, and `grep`, so processes that clear their environment may keep running. `false` with `timedOut: true` means the process may still be running.",
  }),
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).annotate({
  identifier: "ExecResult",
  description:
    "Command execution result. `exitCode` is `null` if the command timed out. Output is UTF-8 decoded; `stdoutTruncated` and `stderrTruncated` indicate output exceeded `maxOutputBytes`.",
});
export type ExecResult = typeof ExecResult.Type;
