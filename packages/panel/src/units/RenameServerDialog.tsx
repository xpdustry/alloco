import { useRenameUnit } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { usePinned } from "../api/seen.ts";
import { NameDialog } from "../ui/NameDialog.tsx";

export function RenameServerDialog({
  unit,
  onClose,
}: {
  readonly unit: Schemas["Unit"];
  readonly onClose: () => void;
}) {
  const rename = useRenameUnit();
  const pinned = usePinned(unit);
  return (
    <NameDialog
      title="Rename server"
      initial={unit.name}
      submitLabel="Rename"
      pending={rename.isPending}
      error={rename.error}
      onClose={onClose}
      onSubmit={(name) =>
        rename.mutate({ unit: unit.id, name, revision: pinned.revision }, { onSuccess: onClose })
      }
    />
  );
}
