import type { Console, Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

import type { Hole } from "../api/consoleBuffer.ts";

type Run = Pick<
  Runtime.UnitRun,
  "id" | "firstSeq" | "startedAt" | "exitedAt" | "exitCode" | "cause"
>;

export interface RunMark<R extends Run = Run> {
  readonly kind: "started" | "restarted" | "exited";
  readonly run: R;
}

type Row =
  | { readonly kind: "line"; readonly line: Console.ConsoleLine }
  | { readonly kind: "hole"; readonly hole: Hole };

type MarkedRow<R extends Run = Run> = Row | { readonly kind: "mark"; readonly mark: RunMark<R> };

export const rowsOf = (
  lines: ReadonlyArray<Console.ConsoleLine>,
  holes: ReadonlyArray<Hole>,
): ReadonlyArray<Row> => {
  const rows: Array<Row> = [];
  let next = 0;
  for (const line of lines) {
    for (let hole = holes[next]; hole !== undefined && hole.from < line.seq; hole = holes[next]) {
      rows.push({ kind: "hole", hole });
      next += 1;
    }
    rows.push({ kind: "line", line });
  }
  return [...rows, ...holes.slice(next).map((hole) => ({ kind: "hole", hole }) as const)];
};

const spanOf = (row: Row) =>
  row.kind === "line" ? { from: row.line.seq, to: row.line.seq } : row.hole;

interface PlacedRun<R extends Run> {
  readonly run: R;
  readonly first: number;
}

const pushExit = <R extends Run>(marked: Array<MarkedRow<R>>, run: R | undefined) => {
  if (run !== undefined && run.exitedAt !== null) {
    marked.push({ kind: "mark", mark: { kind: "exited", run } });
  }
};

// Keep unexpected exits and longer downtime explicit, even when the log lines are adjacent.
const RESTART_GAP_MS = 10_000;

const quickRestart = (previous: Run | undefined, next: Run) => {
  if (previous?.cause !== "planned_stop" || previous.exitedAt === null) return false;
  const gap = DateTime.toEpochMillis(next.startedAt) - DateTime.toEpochMillis(previous.exitedAt);
  return gap >= 0 && gap <= RESTART_GAP_MS;
};

const stepBoundary = <R extends Run>(
  marked: Array<MarkedRow<R>>,
  begun: PlacedRun<R>,
  silent: boolean,
  shownTo: number | null,
  from: number,
  active: PlacedRun<R> | undefined,
): PlacedRun<R> | undefined => {
  const crossed = shownTo === null ? begun.first === from : shownTo < begun.first;
  if (!crossed) return silent ? active : begun;
  if (shownTo !== null && !silent && quickRestart(active?.run, begun.run)) {
    marked.push({ kind: "mark", mark: { kind: "restarted", run: begun.run } });
    return begun;
  }
  if (shownTo !== null) pushExit(marked, active?.run);
  if (silent) {
    if (shownTo !== null) {
      marked.push({ kind: "mark", mark: { kind: "started", run: begun.run } });
      pushExit(marked, begun.run);
    }
    return undefined;
  }
  marked.push({ kind: "mark", mark: { kind: "started", run: begun.run } });
  return begun;
};

export const withRunMarks = <R extends Run>(
  rows: ReadonlyArray<Row>,
  runs: ReadonlyArray<R>,
): ReadonlyArray<MarkedRow<R>> => {
  const placed: ReadonlyArray<PlacedRun<R>> = runs
    .flatMap((run) => (run.firstSeq == null ? [] : [{ run, first: run.firstSeq }]))
    .toSorted(
      (a, b) =>
        a.first - b.first ||
        DateTime.toEpochMillis(a.run.startedAt) - DateTime.toEpochMillis(b.run.startedAt),
    );
  const marked: Array<MarkedRow<R>> = [];
  let next = 0;
  let shownTo: number | null = null;
  let active: PlacedRun<R> | undefined;
  for (const row of rows) {
    const { from, to } = spanOf(row);
    for (; next < placed.length; next += 1) {
      const begun = placed[next];
      if (begun === undefined || begun.first > from) break;
      const silent = placed[next + 1]?.first === begun.first;
      active = stepBoundary(marked, begun, silent, shownTo, from, active);
    }
    marked.push(row);
    shownTo = to;
  }
  if (
    active !== undefined &&
    shownTo !== null &&
    shownTo >= active.first &&
    placed[next] === undefined
  ) {
    pushExit(marked, active.run);
  }
  return marked;
};
