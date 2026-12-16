import { describe, expect, it } from "vitest";

import {
  isActive,
  isDeployable,
  LOG_KEPT,
  LOG_PAGE,
  logPollMs,
  mergeLog,
  readLog,
  type LogSoFar,
} from "./builds.ts";
import { ProblemError } from "./problem.ts";

const page = (seqs: ReadonlyArray<number>, extra: { reset?: boolean; done?: boolean } = {}) => ({
  entries: seqs.map((seq) => ({ seq, text: `line ${seq}` })),
  next: (seqs.at(-1) ?? 0) + 1,
  done: extra.done ?? false,
  epoch: "e1",
  reset: extra.reset ?? false,
});

describe("a build's log", () => {
  it("reads on from where it stopped", () => {
    const first = mergeLog(undefined, page([1, 2]));
    const second = mergeLog(first, page([3], { done: true }));
    expect(second.lines.map((line) => line.seq)).toEqual([1, 2, 3]);
    expect(second).toMatchObject({ next: 4, epoch: "e1", done: true });
  });

  it("starts over when the node renumbered its lines", () => {
    const first = mergeLog(undefined, page([1, 2, 3]));
    const reset = mergeLog(first, page([1], { reset: true }));
    expect(reset.lines.map((line) => line.seq)).toEqual([1]);
  });

  it("keeps only the newest lines, counting those dropped", () => {
    const seqs = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
    const first = mergeLog(undefined, page(seqs(1, LOG_KEPT - 10)));
    expect(first.trimmed).toBe(0);
    const second = mergeLog(first, page(seqs(LOG_KEPT - 9, 30)));
    expect(second.lines).toHaveLength(LOG_KEPT);
    expect(second.trimmed).toBe(20);
    expect(second.lines[0]?.seq).toBe(21);
    expect(mergeLog(second, page([1], { reset: true })).trimmed).toBe(0);
  });
});

describe("catching up on a long log", () => {
  /** A node holding `total` lines, served a page at a time; `done` once all are read. */
  const node = (total: number) => {
    const calls: Array<number> = [];
    const fetchPage = (after: LogSoFar | undefined) => {
      const from = after?.next ?? 0;
      calls.push(from);
      const count = Math.min(LOG_PAGE, total - from);
      const seqs = Array.from({ length: count }, (_, i) => from + i + 1);
      return Promise.resolve({
        ...page(seqs, { done: from + count === total }),
        next: from + count,
      });
    };
    return { calls, fetchPage };
  };

  it("drains full pages back to back, then polls once a second", async () => {
    const { calls, fetchPage } = node(2_500);
    const log = await readLog(undefined, fetchPage);
    expect(calls).toEqual([0, 1_000, 2_000]);
    expect(log).toMatchObject({ next: 2_500, done: true, behind: false, trimmed: 0 });
    expect(log.lines).toHaveLength(2_500);
    expect(logPollMs(log)).toBe(false);
    expect(logPollMs({ ...log, done: false })).toBe(1_000);
  });

  it("stops polling a log the node withholds, not one it was asked for too often", () => {
    const log = { ...mergeLog(undefined, page([1])), done: false };
    const answered = (status: number) => new ProblemError({ title: "No", status }, status);
    expect(logPollMs(log, answered(404))).toBe(false);
    expect(logPollMs(log, answered(429))).toBe(1_000);
    expect(logPollMs(log, answered(503))).toBe(1_000);
  });

  it("stops after a cap per poll, and polls again soon while behind", async () => {
    const { calls, fetchPage } = node(25_000);
    const log = await readLog(undefined, fetchPage);
    expect(calls).toHaveLength(10);
    expect(log).toMatchObject({ next: 10_000, done: false, behind: true, trimmed: 5_000 });
    expect(log.lines).toHaveLength(LOG_KEPT);
    expect(logPollMs(log)).toBeLessThan(1_000);
    const rest = await readLog(log, fetchPage);
    expect(rest.next).toBe(20_000);
    expect(rest.lines.at(-1)?.seq).toBe(20_000);
  });
});

describe("a build's state", () => {
  it("is active while running or waiting on a person", () => {
    expect(isActive("running")).toBe(true);
    expect(isActive("needs_attention")).toBe(true);
    expect(isActive("succeeded")).toBe(false);
    expect(isActive("cancelled")).toBe(false);
  });

  it("deploys only once succeeded with its image still on the node", () => {
    expect(isDeployable({ state: "succeeded", imageAvailable: true })).toBe(true);
    expect(isDeployable({ state: "succeeded", imageAvailable: false })).toBe(false);
    expect(isDeployable({ state: "failed", imageAvailable: true })).toBe(false);
  });
});
