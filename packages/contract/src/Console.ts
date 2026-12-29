import * as Schema from "effect/Schema";

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// Linux PIPE_BUF bounds an atomic write to the container's stdin FIFO.
export const MAX_COMMAND_BYTES = 4096;
export const COMMAND_TOO_LONG = `Shorten the command to at most ${MAX_COMMAND_BYTES} UTF-8 bytes including its newline.`;
export const MAX_OUTPUT_LIMIT = 5000;

export const ConsoleStream = Schema.Literals(["stdout", "stderr", "stdin"]).annotate({
  identifier: "ConsoleStream",
  description: "`stdin` echoes commands sent to the console.",
});

export const ConsoleLine = Schema.Struct({
  seq: Seq,
  at: Schema.DateTimeUtcFromString,
  stream: ConsoleStream,
  text: Schema.String,
}).annotate({
  identifier: "ConsoleLine",
});
export type ConsoleLine = typeof ConsoleLine.Type;

const CommandLine = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isPattern(/^[^\r\n]+$/u),
).annotate({
  description: "Single line without newlines (max 4096 UTF-8 bytes including trailing newline).",
});

export const ConsoleCommand = Schema.Struct({ command: CommandLine }).annotate({
  identifier: "ConsoleCommand",
});
export type ConsoleCommand = typeof ConsoleCommand.Type;

export const ConsoleCommandSent = Schema.Struct({ seq: Seq }).annotate({
  identifier: "ConsoleCommandSent",
  description: "Echoed `stdin` sequence number; pass as `after` to read replies.",
});

export const ConsoleOutput = Schema.Struct({
  lines: Schema.Array(ConsoleLine),
  oldestSeq: Schema.NullOr(Seq),
  latestSeq: Seq,
  truncated: Schema.Boolean,
}).annotate({
  identifier: "ConsoleOutput",
  description:
    "`oldestSeq` is `null` when empty. `truncated` is true if lines after cursor were pruned.",
});
export type ConsoleOutput = typeof ConsoleOutput.Type;

export const ConsoleServerFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("line"),
    seq: Seq,
    at: Schema.DateTimeUtcFromString,
    stream: ConsoleStream,
    text: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("gap"), from: Seq, to: Seq }),
  Schema.Struct({ type: Schema.Literal("ready"), latestSeq: Seq }),
  Schema.Struct({ type: Schema.Literal("sent"), seq: Seq }),
  Schema.Struct({
    type: Schema.Literal("error"),
    code: Schema.Literals([
      "forbidden",
      "not_attached",
      "invalid_frame",
      "frame_too_large",
      "write_failed",
    ]),
    message: Schema.String,
  }),
]).annotate({
  identifier: "ConsoleServerFrame",
  description:
    "`gap` marks lines omitted from replay (fetch via `/console/output`). `ready` starts live stream.",
});
export type ConsoleServerFrame = typeof ConsoleServerFrame.Type;

export const ConsoleClientFrame = Schema.Struct({
  type: Schema.Literal("command"),
  line: CommandLine,
}).annotate({ identifier: "ConsoleClientFrame" });
