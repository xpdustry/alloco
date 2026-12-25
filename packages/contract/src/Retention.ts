/** Backup retention limits outside a policy's scheduled tiers. */

/** Number of newest safety backups retained per volume before older ones are pruned. */
export const SAFETY_BACKUPS_KEPT = 3;

/** Days to keep failed backups as diagnostic evidence before pruning. */
export const FAILED_BACKUP_DAYS = 30;

/** Maximum manual backups per volume; alloco never auto-deletes them and refuses new ones past this cap. */
export const MANUAL_BACKUPS_MAX = 50;

/** Hours a volume export's archive stays downloadable after it finishes. */
export const EXPORT_KEPT_HOURS = 24;

/**
 * Backup kinds that carry a volume's data in or out rather than keep a restore point: each
 * expires, and goes with its volume.
 */
export const isTransfer = (kind: string) => kind === "export" || kind === "uploaded";

/** Hours an uploaded archive is kept after it arrives, unless it is restored sooner. */
export const UPLOAD_KEPT_HOURS = 24;

/** The largest archive one upload into a volume accepts, whatever the volume's cap: 64 GiB. */
export const UPLOAD_MAX_BYTES = 64 * 1024 * 1024 * 1024;
