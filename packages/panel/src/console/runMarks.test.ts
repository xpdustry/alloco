import { describe, expect, it } from "vitest";

import type { Row } from "../api/console.ts";
import { withRunMarks } from "./runMarks.ts";

const line = (seq: number): Row => ({
  kind: "line",
  line: { seq, at: "2026-12-01T10:00:00Z", stream: "stdout", text: `line ${seq}` },
});
const hole = (from: number, to: number): Row => ({
  kind: "hole",
  hole: { from, to, state: "loading" },
});
const run = (id: string, firstSeq: number | null, exited: boolean) => ({
  id,
  firstSeq,
  startedAt: "2026-12-01T10:00:00Z",
  exitedAt: exited ? "2026-12-01T10:05:00Z" : null,
  exitCode: exited ? 1 : null,
  cause: exited ? ("crash" as const) : null,
});

const shape = (rows: ReturnType<typeof withRunMarks>) =>
  rows.map((row) =>
    row.kind === "mark"
      ? `${row.mark.kind} ${row.mark.run.id}`
      : row.kind === "line"
        ? row.line.seq
        : `hole ${row.hole.from}-${row.hole.to}`,
  );

describe("run dividers in the console", () => {
  it("mark each run's start and the exit of the run before it, newest runs first or not", () => {
    const rows = [line(1), line(2), line(3), line(4), line(5)];
    const runs = [run("c", 5, false), run("b", 3, true), run("a", 1, true)];
    expect(shape(withRunMarks(rows, runs))).toEqual([
      "started a",
      1,
      2,
      "exited a",
      "started b",
      3,
      4,
      "exited b",
      "started c",
      5,
    ]);
  });

  it("close the last run once it exited, and leave a running one open", () => {
    expect(shape(withRunMarks([line(1), line(2)], [run("a", 1, true)]))).toEqual([
      "started a",
      1,
      2,
      "exited a",
    ]);
    expect(shape(withRunMarks([line(1)], [run("a", 1, false)]))).toEqual(["started a", 1]);
  });

  it("do not claim a start the view opens after, or one lost in a hole", () => {
    expect(shape(withRunMarks([line(4), line(5)], [run("a", 2, true)]))).toEqual([
      4,
      5,
      "exited a",
    ]);
    expect(
      shape(withRunMarks([line(1), hole(2, 6), line(7)], [run("b", 4, false), run("a", 1, true)])),
    ).toEqual(["started a", 1, "hole 2-6", 7]);
  });

  it("mark a boundary in front of the hole that starts on it", () => {
    expect(
      shape(withRunMarks([line(1), hole(2, 3), line(4)], [run("b", 2, false), run("a", 1, true)])),
    ).toEqual(["started a", 1, "exited a", "started b", "hole 2-3", 4]);
  });

  it("skip runs that wrote nothing, and runs it was not told about", () => {
    expect(shape(withRunMarks([line(1), line(2)], [run("quiet", null, true)]))).toEqual([1, 2]);
    expect(shape(withRunMarks([line(8), line(9)], [run("b", 9, false)]))).toEqual([
      8,
      "started b",
      9,
    ]);
    expect(shape(withRunMarks([], [run("a", 1, true)]))).toEqual([]);
  });

  it("closes silent runs before the next run that shares their firstSeq", () => {
    const a = { ...run("a", 1, true), startedAt: "2026-12-01T10:00:00Z" };
    const silent = { ...run("silent", 3, true), startedAt: "2026-12-01T10:06:00Z" };
    const c = { ...run("c", 3, false), startedAt: "2026-12-01T10:07:00Z" };
    expect(shape(withRunMarks([line(1), line(2), line(3)], [c, silent, a]))).toEqual([
      "started a",
      1,
      2,
      "exited a",
      "started silent",
      "exited silent",
      "started c",
      3,
    ]);
    expect(shape(withRunMarks([line(3)], [c, silent]))).toEqual(["started c", 3]);
  });
});
