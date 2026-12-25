import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type { HttpApiClient } from "effect/http-api";

import type { Api } from "./Api.ts";
import type * as Ids from "./Ids.ts";
import type * as Runtime from "./Runtime.ts";

export type LatestRunLogs = Runtime.RunLogs & {
  readonly runId: Ids.RunId | null;
  readonly note?: string;
};

const RUNS_READ = 10;

const NOTHING_RECENT =
  "No recent run has retained console output. Showing the newest run with a log marker (empty).";

/**
 * Returns the newest `limit` lines from the most recent run that still has retained console output,
 * falling back to the newest run with a log marker or the newest run overall. Stops at the first
 * run whose logs have aged out or after scanning `RUNS_READ` runs.
 */
export const latestRunLogs = Effect.fn("RunLogQueries.latestRunLogs")(function* (
  api: HttpApiClient.ForApi<typeof Api>,
  unitId: Ids.UnitId,
  limit: number | undefined,
) {
  const query = limit === undefined ? {} : { limit };
  const readOf = (runId: Ids.RunId) =>
    Effect.map(
      api.runtime.readRunLogs({ params: { unitId, runId }, query }),
      (logs): LatestRunLogs => ({ runId, ...logs }),
    );
  let fallback: LatestRunLogs | null = null;
  let before: Ids.RunId | undefined = undefined;
  let newestWithoutLogs: Ids.RunId | null = null;
  let read = 0;
  scan: for (;;) {
    const page: {
      readonly runs: ReadonlyArray<Runtime.UnitRun>;
      readonly nextBefore: Ids.RunId | null;
    } = yield* api.runtime.listUnitRuns({
      params: { unitId },
      query: before === undefined ? {} : { before },
    });
    if (newestWithoutLogs === null && page.runs[0] !== undefined) {
      newestWithoutLogs = page.runs[0].id;
    }
    for (const candidate of Arr.filter(page.runs, (each) => each.hasLogs)) {
      const logs = yield* readOf(candidate.id);
      if (logs.lines.length > 0) return logs;
      fallback ??= logs;
      read += 1;
      if (!logs.available || read >= RUNS_READ) break scan;
    }
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
  if (fallback !== null) return { ...fallback, note: NOTHING_RECENT };
  if (newestWithoutLogs === null) {
    const never: LatestRunLogs = { runId: null, lines: [], truncated: false, available: true };
    return never;
  }
  return yield* readOf(newestWithoutLogs);
});
