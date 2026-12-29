import type { Backups } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Record from "effect/Record";

import type { BackupRow } from "./BackupRecords.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** 1970-01-01 was a Thursday, and a week starts on Monday. */
const MONDAY_OFFSET_MS = 4 * DAY_MS;

export type Candidate = Pick<BackupRow, "id" | "seq" | "createdAt" | "saveUnconfirmed">;

const PERIOD_OF: Readonly<Record<keyof Backups.BackupTiers, (backup: Candidate) => number>> = {
  last: ({ seq }) => seq,
  hourly: ({ createdAt }) => Math.floor(createdAt.epochMilliseconds / HOUR_MS),
  daily: ({ createdAt }) => Math.floor(createdAt.epochMilliseconds / DAY_MS),
  weekly: ({ createdAt }) =>
    Math.floor((createdAt.epochMilliseconds - MONDAY_OFFSET_MS) / (7 * DAY_MS)),
  monthly: ({ createdAt }) => {
    const { year, month } = DateTime.toPartsUtc(createdAt);
    return year * 12 + month;
  },
};

/**
 * Which of a policy's finished scheduled backups to delete, given newest first by `seq`: the wall
 * clock may have gone back. Each tier keeps the newest of its latest periods. The newest one whose
 * servers all confirmed that they saved is kept too, however many unconfirmed ones came after it.
 */
export const prunable = <B extends Candidate>(
  newestFirst: ReadonlyArray<B>,
  tiers: Backups.BackupTiers,
): ReadonlyArray<B> => {
  if (!Arr.some(Record.keys(PERIOD_OF), (tier) => (tiers[tier] ?? 0) > 0)) return [];
  const kept = new Set<string>(
    Arr.map(
      Arr.take(
        Arr.filter(newestFirst, (backup) => !backup.saveUnconfirmed),
        1,
      ),
      ({ id }) => id,
    ),
  );
  for (const [tier, periodOf] of Record.toEntries(PERIOD_OF)) {
    const newestOfEach = Arr.dedupeWith(newestFirst, (a, b) => periodOf(a) === periodOf(b));
    for (const { id } of Arr.take(newestOfEach, tiers[tier] ?? 0)) kept.add(id);
  }
  return Arr.filter(newestFirst, ({ id }) => !kept.has(id));
};
