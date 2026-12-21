import type { ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import { Pane, PaneBar } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { FilePath } from "./FilePath.tsx";
import { AddPatchDialog } from "./KeyPatches.tsx";
import { AddFile } from "./ManagedFiles.tsx";
import { keysTargetOf, type ManagePrompt } from "./workspace.ts";

export function Asked({
  unit,
  asking,
  onClose,
}: {
  readonly unit: string;
  readonly asking: ManagePrompt;
  readonly onClose: () => void;
}) {
  if (asking === null) return null;
  return asking.kind === "file" ? (
    <AddFile unit={unit} folder={asking.folder} onClose={onClose} />
  ) : (
    <AddPatchDialog unit={unit} start={asking} onClose={onClose} />
  );
}

export function ManageMenu({
  folder,
  config,
  onAsk,
}: {
  readonly folder: string | null;
  readonly config: Capability;
  readonly onAsk: (asking: ManagePrompt) => void;
}) {
  return (
    <Menu
      label={folder === null ? "Add managed file or keys" : "Manage in this folder"}
      icon={folder === null ? "plus" : "more"}
      align="end"
      toolbar
      entries={managedEntries(folder, config, onAsk)}
    />
  );
}

export const managedEntries = (
  folder: string | null,
  config: Capability,
  onAsk: (asking: ManagePrompt) => void,
): ReadonlyArray<MenuEntry> => {
  const refused = { disabled: !config.allowed, reason: config.reason, group: "managed" };
  return [
    {
      key: "file",
      label: "New managed file…",
      icon: "filePen",
      onSelect: () => onAsk({ kind: "file", folder }),
      ...refused,
    },
    {
      key: "keys",
      label: "Manage keys in a file…",
      icon: "key",
      onSelect: () => onAsk({ kind: "keys", target: keysTargetOf(folder), fixed: false }),
      ...refused,
    },
  ];
};

const emptyOf = (readable: boolean, browsable: boolean) => {
  if (!readable) return "You do not have permission to view mounted volumes.";
  return browsable
    ? "No mounted volumes. You can add managed files or managed keys."
    : "You can view settings, but not files. Managed files and managed keys are available here.";
};

export function NoVolumes({
  readable,
  browsable,
  config,
  onAsk,
}: {
  readonly readable: boolean;
  readonly browsable: boolean;
  readonly config: Capability;
  readonly onAsk: (asking: ManagePrompt) => void;
}) {
  return (
    <Pane className="phone:border-b-0!">
      <EmptyState icon="archive" title="No volumes to browse">
        {emptyOf(readable, browsable)}
      </EmptyState>
      {readable ? (
        <div className="flex flex-wrap justify-center gap-2 px-4 pb-6">
          <GatedButton
            gate={config}
            size="sm"
            variant="outline"
            onClick={() => onAsk({ kind: "file", folder: null })}
          >
            <Icon name="filePen" />
            New managed file
          </GatedButton>
          <GatedButton
            gate={config}
            size="sm"
            variant="outline"
            onClick={() => onAsk({ kind: "keys", target: "", fixed: false })}
          >
            <Icon name="key" />
            Manage keys in a file
          </GatedButton>
        </div>
      ) : null}
    </Pane>
  );
}

export function OffVolume({
  path,
  browsable,
  config,
  back,
  onAsk,
}: {
  readonly path: string;
  readonly browsable: boolean;
  readonly config: Capability;
  readonly back: ReactNode;
  readonly onAsk: (asking: ManagePrompt) => void;
}) {
  return (
    <section aria-label={path} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PaneBar className="gap-1 phone:gap-0">
        {back}
        <FilePath path={path} />
        <ManageMenu folder={path} config={config} onAsk={onAsk} />
      </PaneBar>
      {browsable ? (
        <EmptyState icon="folder" title="Not on a volume">
          Only files managed by alloco appear here.
        </EmptyState>
      ) : (
        <EmptyState icon="lock" title="Managed files only">
          You can view this server's configuration, but not its volume files. The tree only shows
          managed files and key patches.
        </EmptyState>
      )}
    </section>
  );
}
