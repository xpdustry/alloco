import { Backups } from "@alloco/contract";
import * as Schema from "effect/Schema";

import {
  BackupId,
  CHANGES,
  CREATES,
  ProjectId,
  READS,
  REMOVES,
  VolumeId,
  WAITS,
  awaitable,
  awaited,
  bundle,
  change,
  changed,
  defineTool,
  emptied,
  proxyTool,
  started,
} from "./ToolHelpers.ts";

export const { definitions, handlers } = bundle([
  proxyTool("alloco_backups_list", READS, {
    description:
      "List backups of a project's volumes, newest first. Entries of kind `export` and `uploaded` are temporary transfers that expire on their own, not restore points. `saveUnconfirmed` means that the server did not confirm that it saved, so the backup holds what was on disk.",
    parameters: Schema.Struct({ projectId: ProjectId }),
    success: Backups.BackupList,
    request: (api, { projectId }) => api.backups.listBackups({ params: { projectId } }),
  }),
  defineTool("alloco_backup_create", CREATES, {
    description: `Start a volume backup now. ${Backups.PAUSES} If managed files are included, the backup may contain secret values that anyone who downloads it can read. Returns \`operationId\`. ${WAITS}`,
    parameters: awaitable({ volumeId: VolumeId }),
    success: started(Backups.OperationAccepted),
    handle: (api, { volumeId, waitMs }) =>
      awaited(api, waitMs, api.backups.backUpVolume({ params: { volumeId }, query: {} })),
  }),
  defineTool("alloco_backup_restore", CHANGES, {
    description: `Restore a volume from a completed backup. Servers using it stop, a safety backup is created, and the contents are replaced. Servers restart unless \`keepStopped\` is true. Backups with \`includesManagedFiles\` may restore secret values and require \`secrets.manage\` on the project. An \`uploaded\` backup is an archive a person supplied, not a copy alloco took. Returns \`operationId\`. ${WAITS}`,
    parameters: awaitable({ backupId: BackupId, ...Backups.RestoreRequest.fields }),
    success: started(Backups.OperationAccepted),
    handle: (api, { backupId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.backups.restoreBackup({ params: { backupId }, payload })),
  }),
  defineTool("alloco_backup_delete", REMOVES, {
    description: `Delete a backup and its archive for good.`,
    parameters: Schema.Struct({ backupId: BackupId }),
    success: changed(Schema.Null),
    handle: (api, { backupId }) =>
      change(emptied(api.backups.deleteBackup({ params: { backupId } }))),
  }),
]);
