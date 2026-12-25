import type { Catalog } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";

export const SCHEDULED_BACKUPS = "scheduled-backups";
export const UNPROTECTED_VOLUMES = "unprotected-volumes";

const listed = (parts: ReadonlyArray<string>) => Arr.join(parts, ", ");

export interface ScheduledBackups {
  /** Volumes whose policy schedules backups. */
  readonly paced: number;
  /** Paced volumes with no successful scheduled backup yet. */
  readonly waiting: ReadonlyArray<string>;
  readonly overdue: ReadonlyArray<{ readonly name: string; readonly intervals: number }>;
  /** Volumes whose policy has no tier that schedules a backup. */
  readonly unscheduled: ReadonlyArray<{ readonly name: string; readonly policy: string }>;
}

const OVERDUE_FIX =
  "Open the volume's backups and the failed backup operations: check the destination, its credentials and the node's free space.";
const UNSCHEDULED_FIX =
  "Edit the backup policy and add an hourly, daily, weekly or monthly tier. The latest tier only keeps backups; it never schedules one.";

const passing = ({ paced, waiting }: ScheduledBackups) => {
  if (paced === 0) {
    return {
      found: "No volume follows a backup policy.",
      effect: "No volume is backed up on a schedule.",
    };
  }
  return waiting.length > 0
    ? {
        found: `No scheduled backup is overdue. Still waiting for a first backup: ${listed(waiting)}.`,
        effect: "The waiting volumes have no scheduled backup to restore yet.",
      }
    : {
        found: "Every volume following a backup policy has a recent successful backup.",
        effect: "These volumes can be restored to their latest backup.",
      };
};

export const scheduledBackups = (
  volumes: ScheduledBackups,
  overdueIntervals: number,
  wall: number,
): Catalog.NodeHealthCheck => {
  const { overdue, unscheduled } = volumes;
  const base = {
    id: SCHEDULED_BACKUPS,
    title: "Scheduled backups",
    ranAt: DateTime.makeUnsafe(wall),
  };
  if (overdue.length === 0 && unscheduled.length === 0) {
    return { ...base, status: "pass", ...passing(volumes), fix: null };
  }
  const late = Arr.map(overdue, ({ name, intervals }) => `${name} (${intervals} intervals)`);
  const never = Arr.map(unscheduled, ({ name, policy }) => `${name} (${policy})`);
  return {
    ...base,
    status: "degraded",
    found: Arr.join(
      [
        ...(late.length === 0
          ? []
          : [`No successful backup for ${overdueIntervals} or more intervals: ${listed(late)}.`]),
        ...(never.length === 0
          ? []
          : [`The backup policy never schedules a backup: ${listed(never)}.`]),
      ],
      " ",
    ),
    effect: "A restore of these volumes brings back older data, or none.",
    fix: Arr.join(
      [
        ...(late.length === 0 ? [] : [OVERDUE_FIX]),
        ...(never.length === 0 ? [] : [UNSCHEDULED_FIX]),
      ],
      "\n",
    ),
  };
};

export const unprotectedVolumes = (
  volumes: ReadonlyArray<{ readonly name: string; readonly servers: ReadonlyArray<string> }>,
  wall: number,
): Catalog.NodeHealthCheck => {
  const base = {
    id: UNPROTECTED_VOLUMES,
    title: "Volumes without backups",
    ranAt: DateTime.makeUnsafe(wall),
  };
  return volumes.length === 0
    ? {
        ...base,
        status: "pass",
        found: "Every volume in use has a backup policy or is marked as not needing backups.",
        effect: "No volume is left out of backups by accident.",
        fix: null,
      }
    : {
        ...base,
        status: "report",
        found: `No backup policy: ${listed(
          Arr.map(volumes, ({ name, servers }) => `${name} (${listed(servers)})`),
        )}.`,
        effect: "Alloco never backs up these volumes on its own. Their data can be lost for good.",
        fix: 'Choose a backup policy for each volume in its server\'s Volumes tab. If its data does not matter, choose "Backups not needed" to stop this warning.',
      };
};
