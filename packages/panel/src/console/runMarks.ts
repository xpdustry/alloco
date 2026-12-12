/**
 * Places dividers where the console's output crosses from one run to the next. A run's output
 * starts at its `firstSeq` and ends where the next run's starts.
 */
import type { Schemas } from "../api/client.ts";
import type { Row } from "../api/console.ts";

type Run = Pick<
  Schemas["UnitRun"],
  "id" | "firstSeq" | "startedAt" | "exitedAt" | "exitCode" | "cause"
>;

export interface RunMark<R extends Run = Run> {
  readonly kind: "started" | "restarted" | "exited";
  readonly run: R;
}

export type MarkedRow<R extends Run = Run> =
  | Row
  | { readonly kind: "mark"; readonly mark: RunMark<R> };

const spanOf = (row: Row) =>
  row.kind === "line"
    ? { from: row.line.seq, to: row.line.seq }
    : { from: row.hole.from, to: row.hole.to };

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
  const gap = Date.parse(next.startedAt) - Date.parse(previous.exitedAt);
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

/**
 * A boundary is marked only where the view shows both of its sides, or starts exactly on it: a
 * view that opens mid-run, or a boundary lost inside a hole, gets no divider. Runs that exited
 * silently share their `firstSeq` with the next run, so they close before the next run's output.
 */
export const withRunMarks = <R extends Run>(
  rows: ReadonlyArray<Row>,
  runs: ReadonlyArray<R>,
): ReadonlyArray<MarkedRow<R>> => {
  const placed: ReadonlyArray<PlacedRun<R>> = runs
    .flatMap((run) => (run.firstSeq == null ? [] : [{ run, first: run.firstSeq }]))
    .toSorted(
      (a, b) => a.first - b.first || Date.parse(a.run.startedAt) - Date.parse(b.run.startedAt),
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
