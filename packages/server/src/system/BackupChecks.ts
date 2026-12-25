/** Node Health on what a lost disk would take: the off-site database copies and the master key. */
import type { Catalog } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

import type { State } from "./OffsiteBackups.ts";

const DAY = 24 * 60 * 60 * 1000;
const STALE_AFTER = 2 * DAY;

export const offsiteBackup = (
  configured: boolean,
  state: State | null,
  now: number,
): Catalog.NodeHealthCheck => {
  const base = {
    id: "offsite-database-backup",
    title: "Off-site database backup",
    ranAt: DateTime.makeUnsafe(now),
  };
  if (!configured) {
    return {
      ...base,
      status: "report",
      found: "Database backups are only stored on this node.",
      effect: "Losing this node's disk loses the database and every backup of it.",
      fix: "Add an S3 bucket under Node → System → Off-site copies, or run `alloco system backups offsite set`.",
    };
  }
  if (state === null) {
    return {
      ...base,
      status: "report",
      found: "The first off-site copy has not been uploaded yet.",
      effect: "Until then, database backups are only stored on this node.",
      fix: "Wait a few minutes. The upload starts on its own.",
    };
  }
  const { newest, problem } = state;
  const at = newest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(newest.createdAt));
  const last = at === null ? "The bucket has no copy yet." : `The newest copy is from ${at}.`;
  if (problem !== null) {
    return {
      ...base,
      status: "degraded",
      found: `The last off-site upload failed: ${problem.detail}. ${last}`.replace("..", "."),
      effect: "Local database backups continue. New ones are not copied off this node.",
      fix: "Test the bucket under Node → System → Off-site copies, or run `alloco system backups offsite test`. Check its address, credentials and permissions. Alloco retries every hour.",
    };
  }
  if (newest === null || now - newest.createdAt > STALE_AFTER) {
    return {
      ...base,
      status: "degraded",
      found: `No off-site copy is newer than 2 days. ${last}`,
      effect: "Restoring from the bucket would bring back an old database.",
      fix: "Check that local database backups still run under Node → System → Database backups.",
    };
  }
  return {
    ...base,
    status: "pass",
    found: `${last} The bucket holds ${state.copies === 1 ? "1 copy" : `${state.copies} copies`}.`,
    effect: "The database can be restored after losing this node's disk.",
    fix: null,
  };
};

export const masterKeyBackup = (
  backedUpAt: number | null,
  now: number,
): Catalog.NodeHealthCheck => {
  const base = {
    id: "master-key-backup",
    title: "Master key backup",
    ranAt: DateTime.makeUnsafe(now),
  };
  return backedUpAt === null
    ? {
        ...base,
        status: "report",
        found: "Nobody has confirmed a saved copy of master.key.",
        effect:
          "Database backups never include the key. Without it, a restored database cannot decrypt its secrets.",
        fix: "Save the key in your password manager under Node → System → Master key, or run `alloco system master-key export`. It never changes, so once is enough.",
      }
    : {
        ...base,
        status: "pass",
        found: `A saved copy of master.key was confirmed on ${DateTime.formatIso(DateTime.makeUnsafe(backedUpAt))}.`,
        effect: "A restored database can decrypt its secrets.",
        fix: null,
      };
};
