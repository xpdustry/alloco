import type { Catalog } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";

export const SCHEDULED_BACKUPS = "scheduled-backups";
export const UNPROTECTED_VOLUMES = "unprotected-volumes";

const named = (parts: ReadonlyArray<string>) => Arr.join(parts, ", ");

export interface ScheduledBackups {
  /** Volumes whose policy schedules backups. */
  readonly paced: number;
  /** Paced volumes with no successful scheduled backup yet. */
  readonly waiting: ReadonlyArray<string>;
  /** Late volumes whose last scheduled backup failed. Their note says why. */
  readonly failed: ReadonlyArray<Catalog.HealthVolume>;
  /** The other late volumes. */
  readonly late: ReadonlyArray<Catalog.HealthVolume>;
  /** Volumes whose policy has no tier that schedules a backup. */
  readonly unscheduled: ReadonlyArray<Catalog.HealthVolume>;
}

const FAILED_FIX =
  "Open the failed backup of each volume. Check the destination, its credentials and the free space.";
const LATE_FIX =
  "A late volume whose last backup did not fail waits for its turn. Open the running operations: one of them may keep it busy.";
const UNSCHEDULED_FIX =
  "Choose a policy with a schedule, or add an hourly, daily, weekly or monthly tier to this one.";
const NAMED = 3;

const namesOf = (volumes: ReadonlyArray<Catalog.HealthVolume>) => {
  const more = volumes.length - NAMED;
  const names = named(Arr.map(Arr.take(volumes, NAMED), ({ name }) => name));
  return more > 0 ? `${names} and ${more} more` : names;
};

const passing = ({ paced, waiting }: ScheduledBackups) => {
  if (paced === 0) {
    return {
      found: "No volume follows a backup policy.",
      effect: "No volume is backed up on a schedule.",
    };
  }
  return waiting.length > 0
    ? {
        found: `No scheduled backup is overdue. Still waiting for a first backup: ${named(waiting)}.`,
        effect: "The waiting volumes have no scheduled backup to restore yet.",
      }
    : {
        found: "Every volume following a backup policy has a recent successful backup.",
        effect: "These volumes can be restored to their latest backup.",
      };
};

export const scheduledBackups = (
  volumes: ScheduledBackups,
  wall: number,
): Catalog.NodeHealthCheck => {
  const { failed, late, unscheduled } = volumes;
  const base = {
    id: SCHEDULED_BACKUPS,
    title: "Scheduled backups",
    ranAt: DateTime.makeUnsafe(wall),
  };
  const listed = [...failed, ...late, ...unscheduled];
  if (listed.length === 0) {
    return { ...base, status: "pass", ...passing(volumes), fix: null };
  }
  const fixes = [
    ...(failed.length === 0 ? [] : [FAILED_FIX]),
    ...(late.length === 0 ? [] : [LATE_FIX]),
    ...(unscheduled.length === 0 ? [] : [UNSCHEDULED_FIX]),
  ];
  return {
    ...base,
    status: "degraded",
    title: listed.length === unscheduled.length ? "Backups never run" : "Backups are late",
    found: `No recent scheduled backup of ${namesOf(listed)}.`,
    effect: "A restore of these volumes brings back older data, or none.",
    fix: Arr.map(fixes, (text) => ({ text })),
    volumes: listed,
  };
};

export const unprotectedVolumes = (
  volumes: ReadonlyArray<Catalog.HealthVolume>,
  wall: number,
): Catalog.NodeHealthCheck => {
  const base = {
    id: UNPROTECTED_VOLUMES,
    title: "Backup choices",
    ranAt: DateTime.makeUnsafe(wall),
  };
  return volumes.length === 0
    ? {
        ...base,
        status: "pass",
        found: "Every volume in use has a backup policy or a reason to have none.",
        effect: "No volume is left out of backups by accident.",
        fix: null,
      }
    : {
        ...base,
        status: "report",
        title:
          volumes.length === 1
            ? "1 volume has no automatic backups"
            : `${volumes.length} volumes have no automatic backups`,
        found: "If the disk fails, everything since the last manual backup is lost.",
        effect: "Alloco backs up a volume only once it has a policy with a schedule.",
        fix: [{ text: "Choose a backup policy, or say why the volume needs none from Alloco." }],
        volumes,
      };
};
