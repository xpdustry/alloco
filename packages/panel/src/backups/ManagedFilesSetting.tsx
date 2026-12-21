import { type ReactNode, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useEdit, usePinned } from "../api/seen.ts";
import { useIncludeManagedFiles } from "../api/storage.ts";
import { allOf } from "../org/gates.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import type { MenuEntry } from "../ui/Menu.tsx";

type Volume = Schemas["Volume"];

const includesOf = (volume: Volume) => volume.includeManagedFiles;

function IncludeDialog({
  volume,
  onClose,
}: {
  readonly volume: Volume;
  readonly onClose: () => void;
}) {
  const include = useIncludeManagedFiles("inline");
  const { base, revision } = usePinned(volume);
  return (
    <ConfirmDialog
      title="Include managed files in backups?"
      confirmLabel="Include managed files"
      pending={include.isPending}
      error={include.error}
      onClose={onClose}
      onConfirm={() =>
        include.mutate(
          { volume: base.id, policy: base.backupPolicyId, include: true, revision },
          { onSuccess: onClose },
        )
      }
    >
      <p>Backups of {volume.name} will include managed files, which can contain secret values.</p>
      <p>Anyone who can download a backup can read those values.</p>
      {volume.shareGroupGid === null ? null : (
        <p>
          Servers sharing this volume can read the managed files stored in it, secrets included.
        </p>
      )}
      <p>Turning this off later does not change existing backups.</p>
    </ConfirmDialog>
  );
}

export const useManagedFilesSetting = (
  volume: Volume,
): { readonly entry: MenuEntry; readonly dialog: ReactNode } => {
  const edit = useCapability({
    action: "volume.setBackupPolicy",
    targets: { volume: volume.id },
  });
  const reveal = useCapability({
    action: "secret.reveal",
    targets: { scope: `project:${volume.projectId}` },
  });
  const exclude = useIncludeManagedFiles("toast");
  // Follows the live volume directly; this toggle never pins a local draft.
  const shown = useEdit(volume, includesOf);
  const [confirming, setConfirming] = useState(false);
  const on = shown.value;
  const gate = on ? edit : allOf([edit, reveal]);
  return {
    entry: {
      key: "managed-files",
      label: on ? "Include managed files in backups" : "Include managed files in backups…",
      icon: "archive",
      current: on,
      disabled: !gate.allowed || exclude.isPending,
      reason: gate.reason,
      onSelect: () => {
        if (on) {
          exclude.mutate({
            volume: volume.id,
            policy: shown.base.backupPolicyId,
            include: false,
            revision: shown.revision,
          });
        } else setConfirming(true);
      },
    },
    dialog: confirming ? (
      <IncludeDialog volume={volume} onClose={() => setConfirming(false)} />
    ) : null,
  };
};
