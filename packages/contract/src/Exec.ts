import * as Schema from "effect/Schema";

import { MiB } from "./Bytes.ts";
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
      description: "Program and arguments without a shell (use `sh -c` for pipes).",
    }),
  workdir: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^\/[^\0]*$/u), Schema.isMaxLength(4096)).annotate({
      description: "Absolute container working directory (defaults to container's).",
    }),
  ),
  env: Schema.optionalKey(
    Schema.Array(Schema.Struct({ key: VariableKey, value: Schema.String }))
      .check(Schema.isMaxLength(EXEC_BOUNDS.env))
      .annotate({
        description: "Extra env vars (`ALLOCO_EXEC_ID` is reserved).",
      }),
  ),
  timeoutMs: Schema.optionalKey(
    between(EXEC_BOUNDS.timeoutMs.min, EXEC_BOUNDS.timeoutMs.max).annotate({
      description: `Timeout in ms (default ${EXEC_BOUNDS.timeoutMs.default}).`,
    }),
  ),
  maxOutputBytes: Schema.optionalKey(
    between(EXEC_BOUNDS.outputBytes.min, EXEC_BOUNDS.outputBytes.max).annotate({
      description: `Max bytes per stdout/stderr (default/max ${EXEC_BOUNDS.outputBytes.max}).`,
    }),
  ),
}).annotate({
  identifier: "ExecRequest",
  description: "Runs as the unit's user without TTY/stdin. Limit: 2/unit, 8/node (`exec_limit`).",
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
      "True when a timed-out command was confirmed exited; `false` with `timedOut: true` means it may still run.",
  }),
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).annotate({
  identifier: "ExecResult",
  description: "`exitCode` is `null` on timeout.",
});
export type ExecResult = typeof ExecResult.Type;
