import { expect, it } from "vitest";

import { ansiSpans, stripAnsi } from "./ansi.ts";

it("keeps link text without the target or clipboard command, with and without colour", () => {
  const link = "\u001b]8;;https://example.org/\u0007docs\u001b]8;;\u0007\u001b]52;c;Zm9v\u0007";
  expect(stripAnsi(link)).toBe("docs");
  const coloured = `\u001b[31m${link}\u001b[0m`;
  expect(ansiSpans(coloured)).toEqual(ansiSpans("\u001b[31mdocs\u001b[0m"));
  expect(stripAnsi(coloured)).toBe("docs");
});

it("paints palette and true colours until reset without changing the copied text", () => {
  const line = "\u001b[38;5;196mred\u001b[48;2;0;0;255mblue\u001b[0mplain";
  const spans = ansiSpans(line);
  expect(spans.at(-1)).toEqual(ansiSpans("plain")[0]);
  expect(spans.map(({ text, style }) => [text, style])).toEqual([
    ["red", { color: "rgb(255, 0, 0)" }],
    ["blue", { color: "rgb(255, 0, 0)", backgroundColor: "rgb(0, 0, 255)" }],
    ["plain", undefined],
  ]);
  expect(stripAnsi(line)).toBe("redblueplain");
});
