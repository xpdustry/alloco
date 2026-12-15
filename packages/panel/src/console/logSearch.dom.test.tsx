import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { AnsiText } from "./ConsoleLine.tsx";
import { findLogs, indexOfMatch, logsText } from "./logSearch.ts";

const line = (seq: number, text: string): Schemas["ConsoleLine"] => ({
  seq,
  text,
  stream: "stdout",
  at: "2026-12-01T10:00:00Z",
});

describe("finding text in logs", () => {
  it("copies visible build output and preserves the prompt only on console input", () => {
    const build = { seq: 1, text: "\u001b[33mStep\u001b[0m 1" };
    expect(findLogs([build], "Step 1").hits).toHaveLength(1);
    expect(logsText([build, { ...line(2, "status"), stream: "stdin" }, line(3, "running")])).toBe(
      "Step 1\n> status\nrunning",
    );
  });

  it("finds literal text across ANSI spans and leaves the rest styled", async () => {
    const row = line(7, "🟠 \u001b[33m[WARN]\u001b[0m Heap [warn] heap");
    const { hits, byLine } = findLogs([row], "[warn] heap");
    expect(hits).toHaveLength(2);
    expect(findLogs([row], "33m").hits).toEqual([]);
    const box = document.createElement("div");
    const root = createRoot(box);
    await act(async () =>
      root.render(<AnsiText text={row.text} matches={byLine.get(7)} current={hits[0]?.from} />),
    );
    expect(box.querySelectorAll("mark[aria-current]")).toHaveLength(1);
    expect(box.textContent).toBe("🟠 [WARN] Heap [warn] heap");
    expect(box.querySelector(".text-yellow-300 mark")?.textContent).toBe("[WARN]");
    expect(
      [...box.querySelectorAll("mark[data-active]")].map((node) => node.textContent).join(""),
    ).toBe("[WARN] Heap");
    expect(box.querySelector("mark:not([data-active])")?.textContent).toBe("[warn] heap");
    await act(async () => root.unmount());
  });

  it("keeps the selected occurrence when earlier and later lines arrive", () => {
    const original = line(2, "one ONE");
    const selected = findLogs([original], "one").hits[1];
    const { hits } = findLogs([line(1, "one"), original, line(5, "one")], "one");
    expect(indexOfMatch(hits, selected)).toBe(2);
    expect(indexOfMatch(hits, undefined)).toBe(3);
    expect(indexOfMatch(hits.slice(-1), selected)).toBe(0);
    expect(findLogs([original], "").hits).toEqual([]);
  });

  it("bounds highlights to the most recent matches, even inside one line", () => {
    const { hits, byLine, more } = findLogs([line(1, ".".repeat(1500)), line(2, "..")], ".");
    expect(more).toBe(true);
    expect(hits).toHaveLength(1000);
    expect(indexOfMatch(hits, { seq: 1, from: 501, to: 502 })).toBe(0);
    expect(hits[0]).toEqual({ seq: 1, from: 502, to: 503 });
    expect(byLine.get(1)?.[0]).toEqual(hits[0]);
    expect(hits.at(-1)).toEqual({ seq: 2, from: 1, to: 2 });
    expect(findLogs([line(1, ".".repeat(1000))], ".").more).toBe(false);
  });
});
