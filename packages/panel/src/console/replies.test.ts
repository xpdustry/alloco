import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { repliesTo } from "./replies.ts";

const line = (
  seq: number,
  second: number,
  text: string,
  stream: Schemas["ConsoleStream"] = "stdout",
): Schemas["ConsoleLine"] => ({
  seq,
  at: `2026-12-01T10:00:${String(second).padStart(2, "0")}Z`,
  stream,
  text,
});

const LINES = [
  line(1, 0, 'Done (3.2s)! For help, type "help"'),
  line(2, 10, "list", "stdin"),
  line(3, 10, "\u001b[32mThere are 2 of a max of 20 players online\u001b[0m"),
  line(4, 11, "alice, bob"),
  line(5, 30, "bob left the game"),
  line(6, 31, "save-all", "stdin"),
  line(7, 31, "Saved the game"),
];

describe("repliesTo", () => {
  it("announces nothing before a command is sent", () => {
    expect(repliesTo(LINES, null)).toEqual([]);
  });

  it("keeps the answer to the command, not the background lines after it", () => {
    expect(repliesTo(LINES, 1)).toEqual([
      { seq: 3, text: "There are 2 of a max of 20 players online" },
      { seq: 4, text: "alice, bob" },
    ]);
  });

  it("stops at the next command, and waits for the echo before answering", () => {
    expect(
      repliesTo(
        [
          ...LINES.slice(0, 4),
          line(5, 11, "op bob", "stdin"),
          line(6, 11, "Made bob a server operator"),
        ],
        1,
      ),
    ).toEqual([
      { seq: 3, text: "There are 2 of a max of 20 players online" },
      { seq: 4, text: "alice, bob" },
    ]);
    expect(repliesTo(LINES, 7)).toEqual([]);
  });
});
