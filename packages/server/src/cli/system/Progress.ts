/**
 * What a long CLI step is doing, on stderr so stdout keeps the result alone: a bar redrawn in place
 * on a terminal, and plain lines anywhere else (a log, CI, a pipe), which a redrawn line would fill
 * with carriage returns.
 */
import * as NodeTty from "node:tty";

import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

/** Whether stderr is a terminal, which can redraw a line in place. */
export const Terminal = Context.Reference<boolean>("alloco/cli/system/Progress/Terminal", {
  defaultValue: () => NodeTty.isatty(2),
});

const MIB = 1024 * 1024;
const WIDTH = 24;
/** A plain line every quarter: often enough to see it move, rarely enough for a log. */
const QUARTERS = 4;
/** Moves to the start of the line and clears it, as a redrawn bar needs. */
const REDRAW = "\r\u001b[2K";

const mib = (bytes: number) => (bytes / MIB).toFixed(1);

/** `done` of `total` bytes as a terminal line, or as a running count when the size is unknown. */
export const barOf = (done: number, total: number | undefined) => {
  if (total === undefined || total <= 0) return `${mib(done)} MiB`;
  const ratio = Math.min(done / total, 1);
  const filled = Math.round(ratio * WIDTH);
  const percent = String(Math.floor(ratio * 100)).padStart(3);
  return `[${"#".repeat(filled)}${"-".repeat(WIDTH - filled)}] ${percent}%  ${mib(done)}/${mib(total)} MiB`;
};

interface Progress {
  /** A step that starts now, on a line of its own. */
  readonly step: (text: string) => Effect.Effect<void>;
  /** How far a download is; `total` is unknown when the server sent no length. */
  readonly bytes: (done: number, total: number | undefined) => Effect.Effect<void>;
  /** Ends a bar left on screen, so an error or the result starts a line of its own. */
  readonly done: Effect.Effect<void>;
}

export const make = Effect.gen(function* () {
  const terminal = yield* Terminal;
  const stdio = yield* Stdio.Stdio;
  const write = (text: string) =>
    Stream.run(Stream.make(text), stdio.stderr({ endOnDone: false })).pipe(Effect.orDie);
  let shown = "";
  let quarter = 0;
  const done: Progress["done"] = Effect.suspend(() => {
    if (shown === "") return Effect.void;
    shown = "";
    return write("\n");
  });
  const step: Progress["step"] = (text) => Effect.andThen(done, Console.error(text));
  const bytes: Progress["bytes"] = (received, total) =>
    Effect.suspend(() => {
      if (terminal) {
        const bar = barOf(received, total);
        if (bar === shown) return Effect.void;
        shown = bar;
        return write(`${REDRAW}${bar}`);
      }
      if (total === undefined || total <= 0) return Effect.void;
      const reached = Math.floor((Math.min(received, total) / total) * QUARTERS);
      if (reached <= quarter) return Effect.void;
      quarter = reached;
      return Console.error(`  ${mib(received)}/${mib(total)} MiB (${(reached * 100) / QUARTERS}%)`);
    });
  return { step, bytes, done } satisfies Progress;
});
