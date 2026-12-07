/**
 * Wire schemas for unit consoles: numbered output lines, stdin commands, and WebSocket frames
 * exchanged on `GET /v1/units/:unitId/console`.
 */
import * as Schema from "effect/Schema";

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const MAX_COMMAND_CHARS = 4096;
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
  description: "One line of a unit's console. `seq` never repeats, across runs and restarts.",
});
export type ConsoleLine = typeof ConsoleLine.Type;

const CommandLine = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_COMMAND_CHARS),
  Schema.isPattern(/^[^\r\n]+$/u),
).annotate({ description: "One line, without line breaks." });

export const ConsoleCommand = Schema.Struct({ command: CommandLine }).annotate({
  identifier: "ConsoleCommand",
});
export type ConsoleCommand = typeof ConsoleCommand.Type;

export const ConsoleCommandSent = Schema.Struct({ seq: Seq }).annotate({
  identifier: "ConsoleCommandSent",
  description: "The `seq` of the command's `stdin` echo: output after it answers the command.",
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
    "`oldestSeq` is the first line's `seq`, `null` when none came back; `latestSeq` the newest line the console holds. `truncated`: lines after the cursor were pruned before this read.",
});
export type ConsoleOutput = typeof ConsoleOutput.Type;

/** Server-to-client JSON text frames sent over the console WebSocket. */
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
    "`gap`: lines `from`..`to` are not sent here; read them from `/console/output`. `ready`: the replay is over, live lines follow.",
});
export type ConsoleServerFrame = typeof ConsoleServerFrame.Type;

/** Client-to-server JSON text frames sent over the console WebSocket. */
export const ConsoleClientFrame = Schema.Struct({
  type: Schema.Literal("command"),
  line: CommandLine,
}).annotate({ identifier: "ConsoleClientFrame" });
export type ConsoleClientFrame = typeof ConsoleClientFrame.Type;
