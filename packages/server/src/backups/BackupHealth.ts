import type { Catalog } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";

type Volumes = ReadonlyArray<Catalog.HealthVolume>;

const NAMED = 3;

const namesOf = (volumes: Volumes) => {
  const names = Arr.map(Arr.take(volumes, NAMED), ({ name }) => name);
  const more = volumes.length - NAMED;
  return `${Arr.join(names, ", ")}${more > 0 ? ` and ${more} more` : ""}`;
};

/** The volumes that follow a policy. `waiting` names those without a scheduled backup so far. */
export interface Scheduled {
  readonly count: number;
  readonly waiting: ReadonlyArray<string>;
  readonly late: Volumes;
}

const onTime = ({ count, waiting }: Scheduled) => {
  if (count === 0) {
    return {
      found: "No volume follows a backup policy.",
      effect: "No volume is backed up on a schedule.",
    };
  }
  return waiting.length === 0
    ? {
        found: "No scheduled backup is overdue.",
        effect: "Volumes that follow a backup policy can be restored to their latest backup.",
      }
    : {
        found: `No scheduled backup is overdue. Still waiting for a first backup: ${Arr.join(waiting, ", ")}.`,
        effect: "The waiting volumes have no scheduled backup to restore yet.",
      };
};

export const scheduledBackups = (scheduled: Scheduled, now: number): Catalog.NodeHealthCheck => {
  const base = { id: "scheduled-backups", ranAt: DateTime.makeUnsafe(now) };
  const { late } = scheduled;
  return late.length === 0
    ? { ...base, title: "Scheduled backups", status: "pass", ...onTime(scheduled), fix: null }
    : {
        ...base,
        title: "Backups are late",
        status: "degraded",
        found: `No recent scheduled backup of ${namesOf(late)}.`,
        effect: "A restore of these volumes brings back older data, or none.",
        fix: [
          {
            text: "Open the last backup of each volume. If it failed, check the destination, its credentials and the free space. If not, a running operation may keep the volume busy.",
          },
        ],
        volumes: late,
      };
};

export const unprotectedVolumes = (volumes: Volumes, now: number): Catalog.NodeHealthCheck => {
  const base = { id: "unprotected-volumes", ranAt: DateTime.makeUnsafe(now) };
  return volumes.length === 0
    ? {
        ...base,
        title: "Backup choices",
        status: "pass",
        found: "Every volume in use has a backup policy or a reason to have none.",
        effect: "No volume is left out of backups by accident.",
        fix: null,
      }
    : {
        ...base,
        title:
          volumes.length === 1
            ? "1 volume has no automatic backups"
            : `${volumes.length} volumes have no automatic backups`,
        status: "report",
        found: "If the disk fails, everything since the last manual backup is lost.",
        effect: "Alloco backs up a volume only once it has a policy with a schedule.",
        fix: [{ text: "Choose a backup policy, or say why the volume needs none from Alloco." }],
        volumes,
      };
};
