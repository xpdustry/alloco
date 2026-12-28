import { Runtime } from "@alloco/contract";

import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { SetVolumeBackupPolicy } from "./backupsApi.ts";

export const { definition: BackupContentsDialog } = makeConfirmAction({
  name: "BackupContentsDialog",
  target: Runtime.Volume,
  describe: (volume) => ({
    title: "Include managed files in backups?",
    description: `Backups of ${volume.name} will include managed files, which can contain secret values. Anyone who can download a backup can read those values.${
      volume.shareGroupGid === null
        ? ""
        : " Servers sharing this volume can read the managed files stored in it, secrets included."
    } Turning this off later does not change existing backups.`,
    confirmLabel: "Include managed files",
  }),
  run: (volume) =>
    SetVolumeBackupPolicy.make({
      params: { volumeId: volume.id },
      payload: {
        backupPolicyId: volume.backupPolicyId,
        includeManagedFiles: true,
        revision: volume.revision,
      },
    }),
  done: "Backup settings saved",
});
