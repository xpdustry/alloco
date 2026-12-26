import { Backups } from "@alloco/contract";
import { Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import {
  BackupId,
  CHANGES,
  CREATES,
  ProjectId,
  READS,
  REMOVES,
  type V1,
  VolumeId,
  WAITS,
  awaitable,
  awaited,
  call,
  change,
  changed,
  emptied,
  started,
  tool,
} from "./ToolHelpers.ts";

export const definitions = [
  tool("alloco_backups_list", READS, {
    description:
      "List backups of a project's volumes, newest first. Entries of kind `export` and `uploaded` are temporary transfers that expire on their own, not restore points. `saveUnconfirmed` means that the server did not confirm that it saved, so the backup holds what was on disk.",
    parameters: Schema.Struct({ projectId: ProjectId }),
    success: Backups.BackupList,
  }),
  tool("alloco_backup_create", CREATES, {
    description: `Start a volume backup now. ${Backups.PAUSES} If managed files are included, the backup may contain secret values that anyone who downloads it can read. Returns \`operationId\`. ${WAITS}`,
    parameters: awaitable({ volumeId: VolumeId }),
    success: started(Backups.OperationAccepted),
  }),
  tool("alloco_backup_restore", CHANGES, {
    description: `Restore a volume from a completed backup. Servers using it stop, a safety backup is created, and the contents are replaced. Servers restart unless \`keepStopped\` is true. Backups with \`includesManagedFiles\` may restore secret values and require \`secrets.manage\` on the project. An \`uploaded\` backup is an archive a person supplied, not a copy alloco took. Returns \`operationId\`. ${WAITS}`,
    parameters: awaitable({ backupId: BackupId, ...Backups.RestoreRequest.fields }),
    success: started(Backups.OperationAccepted),
  }),
  tool("alloco_backup_delete", REMOVES, {
    description: `Delete a backup and its archive for good.`,
    parameters: Schema.Struct({ backupId: BackupId }),
    success: changed(Schema.Null),
  }),
] as const;

const toolkit = Toolkit.make(...definitions);

export const handlers = (api: V1) =>
  toolkit.of({
    alloco_backups_list: ({ projectId }) =>
      call(api.backups.listBackups({ params: { projectId } })),
    alloco_backup_restore: ({ backupId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.backups.restoreBackup({ params: { backupId }, payload })),
    alloco_backup_create: ({ volumeId, waitMs }) =>
      awaited(api, waitMs, api.backups.backUpVolume({ params: { volumeId }, query: {} })),
    alloco_backup_delete: ({ backupId }) =>
      change(emptied(api.backups.deleteBackup({ params: { backupId } }))),
  });
