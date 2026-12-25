import { TestTerminal } from "@alloco/contract";
import { describe, expect, it } from "vitest";

import * as Lines from "./ConsoleLines.ts";

const encoder = new TextEncoder();

describe("console lines as the node keeps them", () => {
  it("keeps only text and styles of hostile output, however it arrives", () => {
    const raw = TestTerminal.HOSTILE_LINES.map((line) => `${line.raw}\r\n`).join("");
    const bytes = encoder.encode(raw);
    // Byte by byte: no escape survives by straddling a chunk edge.
    const framer = Lines.framer();
    const lines = [...bytes].flatMap((byte) => framer.push(Uint8Array.of(byte)));
    lines.push(...framer.flush());
    expect(lines).toEqual(TestTerminal.HOSTILE_LINES.map((line) => line.kept));
    for (const line of lines) expect(TestTerminal.obeyable(line)).toBe(false);
  });

  it("keeps the last line, cut short, to its text and styles", () => {
    const framer = Lines.framer();
    expect(framer.push(encoder.encode("\u001b]0;pwned\u0007tail\u001b[3"))).toEqual([]);
    expect(framer.flush()).toEqual(["tail"]);
  });
});
