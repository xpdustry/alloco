/** Wire schemas for one-shot commands run inside a unit's running container. */
import * as Schema from "effect/Schema";

import { VariableKey } from "./Catalog.ts";
import { MiB } from "./pure/Bytes.ts";

/** Set on every command to find its processes again; callers may not set it. */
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
        "The program and its arguments, run as they are: no shell. Wrap in `sh -c` for pipes or redirections.",
    }),
  workdir: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^\/[^\0]*$/u), Schema.isMaxLength(4096)).annotate({
      description: "Absolute directory to run in; the container's own by default.",
    }),
  ),
  env: Schema.optionalKey(
    Schema.Array(Schema.Struct({ key: VariableKey, value: Schema.String }))
      .check(Schema.isMaxLength(EXEC_BOUNDS.env))
      .annotate({
        description:
          "Variables added to the unit's own environment for this command. `ALLOCO_EXEC_ID` is reserved.",
      }),
  ),
  timeoutMs: Schema.optionalKey(
    between(EXEC_BOUNDS.timeoutMs.min, EXEC_BOUNDS.timeoutMs.max).annotate({
      description: `How long the command may run (default ${EXEC_BOUNDS.timeoutMs.default}). Past it, alloco stops reading and kills it, see \`killed\`.`,
    }),
  ),
  maxOutputBytes: Schema.optionalKey(
    between(EXEC_BOUNDS.outputBytes.min, EXEC_BOUNDS.outputBytes.max).annotate({
      description: `Most bytes kept of stdout, and of stderr (default and at most ${EXEC_BOUNDS.outputBytes.max}). The rest is read and dropped.`,
    }),
  ),
}).annotate({
  identifier: "ExecRequest",
  description:
    "One command run inside the unit's running container as the unit's user, without a terminal or stdin. At most 2 run at once per unit and 8 per node; more are refused `exec_limit`.",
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
      "Whether alloco confirmed a timed-out command ended. Killing is best effort: it finds the command's processes by `ALLOCO_EXEC_ID` in their environment, using the image's `/bin/sh`, `tr` and `grep`, so one that clears its environment escapes it. `false` with `timedOut` means it may still be running.",
  }),
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).annotate({
  identifier: "ExecResult",
  description:
    "`exitCode` is `null` when the command timed out. Output is decoded as UTF-8; `*Truncated`: bytes past `maxOutputBytes` were dropped.",
});
export type ExecResult = typeof ExecResult.Type;
