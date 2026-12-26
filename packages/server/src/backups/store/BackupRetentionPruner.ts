/**
 * Grandfather-father-son retention for backups. Evaluates only completed `scheduled` backups
 * (never `manual` or `safety`) and orders newest-first by `seq`, not wall clock, so clock
 * rollbacks cannot age out recent backups.
 */
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Tiers = Schema.Struct({
  last: Schema.optionalKey(Count),
  hourly: Schema.optionalKey(Count),
  daily: Schema.optionalKey(Count),
  weekly: Schema.optionalKey(Count),
  monthly: Schema.optionalKey(Count),
});
export type Tiers = typeof Tiers.Type;

export type BackupKind = "scheduled" | "manual" | "safety" | "export" | "uploaded";

export interface Candidate {
  readonly id: string;
  readonly kind: BackupKind;
  readonly state: "running" | "done" | "failed" | "deleting" | "missing";
  /** A server that saves for backups ran and did not confirm that it had. */
  readonly unsaved: boolean;
  readonly seq: number;
  readonly createdAt: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// 1970-01-01 was a Thursday; offset by 4 days so weekly buckets start on Monday (ISO 8601).
const MONDAY_OFFSET_MS = 4 * DAY_MS;

type Bucket = (createdAt: number) => number;

type ScheduledTier = Exclude<keyof Tiers, "last">;

const BUCKET_BY_TIER: Readonly<Record<ScheduledTier, Bucket>> = {
  hourly: (at) => Math.floor(at / HOUR_MS),
  daily: (at) => Math.floor(at / DAY_MS),
  weekly: (at) => Math.floor((at - MONDAY_OFFSET_MS) / (7 * DAY_MS)),
  monthly: (at) => {
    const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(at));
    return parts.year * 12 + parts.month;
  },
};

const BUCKETS = Record.toEntries(BUCKET_BY_TIER);

const keptBy = (newestFirst: ReadonlyArray<Candidate>, count: number, bucket: Bucket) => {
  const kept = new Set<string>();
  const seen = new Set<number>();
  for (const backup of newestFirst) {
    if (seen.size >= count) break;
    const key = bucket(backup.createdAt);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.add(backup.id);
  }
  return kept;
};

const configured = (tiers: Tiers) =>
  (tiers.last ?? 0) > 0 || Arr.some(BUCKETS, ([tier]) => (tiers[tier] ?? 0) > 0);

/**
 * Returns backup IDs to delete, oldest first. The newest backup not `unsaved` is kept beside what
 * the tiers keep, however many unsaved ones came after it.
 * Deletes nothing if all tiers are zero/omitted.
 */
export const prunable = (
  backups: ReadonlyArray<Candidate>,
  tiers: Tiers,
): ReadonlyArray<string> => {
  if (!configured(tiers)) return [];
  const eligible = Arr.sort(
    Arr.filter(backups, (backup) => backup.kind === "scheduled" && backup.state === "done"),
    (a: Candidate, b: Candidate) => (a.seq > b.seq ? -1 : a.seq < b.seq ? 1 : 0),
  );
  const kept = new Set(Arr.map(Arr.take(eligible, tiers.last ?? 0), (backup) => backup.id));
  for (const [tier, bucket] of BUCKETS) {
    for (const id of keptBy(eligible, tiers[tier] ?? 0, bucket)) kept.add(id);
  }
  const confirmed = Arr.findFirst(eligible, (backup) => !backup.unsaved);
  if (Option.isSome(confirmed)) kept.add(confirmed.value.id);
  return Arr.map(
    Arr.reverse(Arr.filter(eligible, (backup) => !kept.has(backup.id))),
    (backup) => backup.id,
  );
};
