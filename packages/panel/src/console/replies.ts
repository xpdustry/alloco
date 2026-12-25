import type { Console } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

import { stripAnsi } from "./ansi.ts";

type Line = Console.ConsoleLine;

const REPLY_WINDOW_MS = 5000;
const REPLY_LINES = 10;

/** The output answering the first command echoed after `after`: the lines up to the next command, within a few seconds of the echo on the node's clock. */
export const repliesTo = (lines: ReadonlyArray<Line>, after: number | null) => {
  if (after === null) return [];
  const echo = lines.findIndex((line) => line.seq > after && line.stream === "stdin");
  const asked = lines[echo];
  if (asked === undefined) return [];
  const until = DateTime.toEpochMillis(asked.at) + REPLY_WINDOW_MS;
  const rest = lines.slice(echo + 1);
  const end = rest.findIndex(
    (line) => line.stream === "stdin" || DateTime.toEpochMillis(line.at) > until,
  );
  return (end === -1 ? rest : rest.slice(0, end))
    .slice(0, REPLY_LINES)
    .map((line) => ({ seq: line.seq, text: stripAnsi(line.text) }));
};
