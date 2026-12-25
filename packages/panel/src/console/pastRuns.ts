import type { Ids, Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

import { describeRun } from "../server/runs.ts";
import type { MenuEntry } from "../ui/Menu.ts";
import { formatDayHeading } from "../ui/RelativeTime.ts";

const PAST_RUNS = 10;

export interface PastRun {
  readonly run: Runtime.UnitRun;
  readonly view: ReturnType<typeof describeRun>;
}

export const describedOf = (runs: ReadonlyArray<Runtime.UnitRun>): ReadonlyArray<PastRun> =>
  runs.map((run, index) => ({ run, view: describeRun(run, index > 0) }));

export const pastOf = (runs: ReadonlyArray<Runtime.UnitRun>): ReadonlyArray<PastRun> =>
  describedOf(runs)
    .filter(({ run }) => run.exitedAt !== null)
    .slice(0, PAST_RUNS);

const clock = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", timeStyle: "medium" });

export const pastRunEntries = (
  runs: ReadonlyArray<PastRun>,
  opened: Ids.RunId | null,
  now: DateTime.Utc | null,
): ReadonlyArray<MenuEntry> =>
  runs.map(({ run, view }) => ({
    value: run.id,
    label: view.label,
    mark: { dot: view.tone === "destructive" ? "danger" : "idle" },
    note: [
      now === null ? null : formatDayHeading(run.startedAt, now),
      clock(run.startedAt),
      run.hasLogs ? null : "No saved logs",
    ]
      .filter((part) => part !== null)
      .join(" "),
    current: run.id === opened,
    disabled: !run.hasLogs,
  }));
