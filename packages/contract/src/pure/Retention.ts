/** Backup retention limits outside a policy's scheduled tiers. */

/** Number of newest safety backups retained per volume before older ones are pruned. */
export const SAFETY_BACKUPS_KEPT = 3;

/** Days to keep failed backups as diagnostic evidence before pruning. */
export const FAILED_BACKUP_DAYS = 30;

/** Maximum manual backups per volume; alloco never auto-deletes them and refuses new ones past this cap. */
export const MANUAL_BACKUPS_MAX = 50;
