import * as Schema from "effect/Schema";

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// Linux PIPE_BUF bounds an atomic write to the container's stdin FIFO.
export const MAX_COMMAND_BYTES = 4096;
export const COMMAND_TOO_LONG = `Shorten the command to at most ${MAX_COMMAND_BYTES} UTF-8 bytes including its newline.`;
export const MAX_OUTPUT_LIMIT = 5000;

export const ConsoleStream = Schema.Literals(["stdout", "stderr", "stdin"]).annotate({
  identifier: "ConsoleStream",
  description: "`stdin` lines echo the commands sent to the console.",
});
export type ConsoleStream = typeof ConsoleStream.Type;

export const ConsoleLine = Schema.Struct({
  seq: Seq,
  at: Schema.DateTimeUtcFromString,
  stream: ConsoleStream,
  text: Schema.String,
}).annotate({
  identifier: "ConsoleLine",
  description: "Single unit console line. `seq` increases monotonically across runs and restarts.",
});
export type ConsoleLine = typeof ConsoleLine.Type;

const CommandLine = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isPattern(/^[^\r\n]+$/u),
).annotate({
  description:
    "Single command line without line breaks. At most 4096 UTF-8 bytes including the newline added by the server.",
});

export const ConsoleCommand = Schema.Struct({ command: CommandLine }).annotate({
  identifier: "ConsoleCommand",
});
export type ConsoleCommand = typeof ConsoleCommand.Type;

export const ConsoleCommandSent = Schema.Struct({ seq: Seq }).annotate({
  identifier: "ConsoleCommandSent",
  description:
    "Sequence number of the echoed `stdin` line. Pass it as `after` to read subsequent output.",
});
export type ConsoleCommandSent = typeof ConsoleCommandSent.Type;

export const ConsoleOutput = Schema.Struct({
  lines: Schema.Array(ConsoleLine),
  oldestSeq: Schema.NullOr(Seq),
  latestSeq: Seq,
  truncated: Schema.Boolean,
}).annotate({
  identifier: "ConsoleOutput",
  description:
    "`oldestSeq` is the first returned line's sequence number, or `null` if no lines were returned. `latestSeq` is the newest line stored in the console. `truncated` is true when lines after the cursor were pruned before this read.",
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
    "Server-to-client WebSocket frame. `gap` indicates lines `from` through `to` were omitted from replay and can be fetched from `/console/output`. `ready` marks the end of replay before live lines stream.",
});
export type ConsoleServerFrame = typeof ConsoleServerFrame.Type;

export const ConsoleClientFrame = Schema.Struct({
  type: Schema.Literal("command"),
  line: CommandLine,
}).annotate({ identifier: "ConsoleClientFrame" });
export type ConsoleClientFrame = typeof ConsoleClientFrame.Type;
