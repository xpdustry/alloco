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
  alloco = "alloco",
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
      title: "Database backups are only on this node",
      found: "Losing this node's disk loses the database and every backup of it.",
      effect: "Alloco copies each new database backup to the bucket.",
      fix: [{ text: "Add an S3 bucket under Node → System → Off-site copies." }],
    };
  }
  if (state === null) {
    return {
      ...base,
      status: "report",
      title: "The first off-site copy is on its way",
      found: "The first off-site copy has not been uploaded yet.",
      effect: "Until then, database backups are only stored on this node.",
      fix: [{ text: "Wait a few minutes. The upload starts on its own." }],
    };
  }
  const { newest, problem } = state;
  const at = newest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(newest.createdAt));
  const last = at === null ? "The bucket has no copy yet." : `The newest copy is from ${at}.`;
  if (problem !== null) {
    return {
      ...base,
      status: "degraded",
      title: "Off-site database backups fail",
      found: `The last off-site upload failed: ${problem.detail}. ${last}`.replace("..", "."),
      effect: "Local database backups continue. Alloco retries the copy every hour.",
      fix: [
        { text: "Check the bucket's address, credentials and permissions." },
        { text: "Then test it under Node → System → Off-site copies, or with:" },
        { command: `${alloco} system backups offsite test` },
      ],
    };
  }
  if (newest === null || now - newest.createdAt > STALE_AFTER) {
    return {
      ...base,
      status: "degraded",
      title: "The off-site database backup is old",
      found: `No off-site copy is newer than 2 days. ${last}`,
      effect: "Restoring from the bucket would bring back an old database.",
      fix: [
        {
          text: "Check that local database backups still run under Node → System → Database backups.",
        },
      ],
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
        title: "No saved copy of the master key was confirmed",
        found: "Without it, a restored database cannot decrypt its secrets.",
        effect: "Database backups never include the key.",
        fix: [
          {
            text: "Save the key in your password manager and confirm it under Node → System → Master key. It never changes, so once is enough.",
          },
        ],
      }
    : {
        ...base,
        status: "pass",
        found: `A saved copy of master.key was confirmed on ${DateTime.formatIso(DateTime.makeUnsafe(backedUpAt))}.`,
        effect: "A restored database can decrypt its secrets.",
        fix: null,
      };
};
