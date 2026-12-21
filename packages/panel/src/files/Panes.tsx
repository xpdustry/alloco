import type { ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import type { MenuEntry } from "../ui/Menu.tsx";
import { Browser } from "./Browser.tsx";
import { FileEditor } from "./FileEditor.tsx";
import { FileMenu, type Pin } from "./FileMenu.tsx";
import { FileHeader } from "./FilePath.tsx";
import { KeysAside, ManagedInspector } from "./Inspectors.tsx";
import { managedEntries, OffVolume } from "./Manage.tsx";
import type { Notable } from "./notable.ts";
import { rootOf, untouched, type ManagePrompt, type SelectedEntry } from "./workspace.ts";

function Unreadable({
  path,
  managed,
  pin,
  entries,
  back,
  onClose,
}: {
  readonly path: string;
  readonly managed: boolean;
  readonly pin: Pin;
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly back: ReactNode;
  readonly onClose: () => void;
}) {
  return (
    <section aria-label={path} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <FileHeader path={path} back={back} onClose={onClose}>
        <FileMenu pin={pin} entries={entries} />
      </FileHeader>
      {managed ? (
        <EmptyState icon="lock" title="Managed by alloco">
          You don't have permission to read this managed file. Ask your admin for access.
        </EmptyState>
      ) : (
        <EmptyState icon="lock" title="File contents hidden">
          Requires permission to read files.
        </EmptyState>
      )}
    </section>
  );
}

function EditorWithKeys({
  unit,
  shown,
  browsable,
  patch,
  config,
  pin,
  entries,
  back,
  onClose,
  onOpen,
}: {
  readonly unit: string;
  readonly shown: SelectedEntry;
  readonly browsable: boolean;
  readonly patch: Schemas["KeyPatch"] | null;
  readonly config: Capability;
  readonly pin: Pin;
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly back: ReactNode;
  readonly onClose: () => void;
  readonly onOpen: (path: string, size: number) => void;
}) {
  return (
    <div
      className={cn(
        // On a phone they fold into a strip above the text.
        "min-h-0 min-w-0 flex-1 phone:flex phone:flex-col desk:grid",
        patch === null
          ? "desk:grid-rows-1"
          : "desk:grid-rows-keys desk:xl:grid-cols-keys desk:xl:grid-rows-1",
      )}
    >
      {browsable && shown.hidden !== true ? (
        <FileEditor
          key={shown.path}
          unit={unit}
          path={shown.path}
          size={shown.size}
          pin={pin}
          entries={entries}
          back={back}
          onClose={onClose}
          onOpen={onOpen}
        />
      ) : (
        <Unreadable
          path={shown.path}
          managed={shown.hidden === true}
          pin={pin}
          entries={entries}
          back={back}
          onClose={onClose}
        />
      )}
      {patch === null ? null : <KeysAside unit={unit} patch={patch} write={config} />}
    </div>
  );
}

const manageEntries = (
  path: string,
  config: Capability,
  onAsk: (asking: ManagePrompt) => void,
): ReadonlyArray<MenuEntry> => [
  {
    key: "keys",
    label: "Manage keys in this file…",
    icon: "key",
    group: "managed",
    disabled: !config.allowed,
    reason: config.reason,
    onSelect: () => onAsk({ kind: "keys", target: path, fixed: true }),
  },
];

export function FolderPane({
  unit,
  mounts,
  path,
  browsable,
  write,
  start,
  back,
  dotted,
  kept,
  onDotted,
  onAsk,
  onShow,
}: {
  readonly unit: string;
  readonly mounts: ReadonlyArray<Schemas["UnitMount"]>;
  readonly path: string;
  readonly browsable: boolean;
  readonly write: Capability;
  readonly start: Capability;
  readonly back: ReactNode;
  readonly dotted: boolean;
  readonly kept: ReadonlyArray<string>;
  readonly onDotted: () => void;
  readonly onAsk: (asking: ManagePrompt) => void;
  readonly onShow: (shown: SelectedEntry) => void;
}) {
  const root = rootOf(mounts, path);
  return root === null ? (
    <OffVolume path={path} browsable={browsable} config={start} back={back} onAsk={onAsk} />
  ) : (
    <Browser
      unit={unit}
      root={root}
      path={path}
      write={write}
      back={back}
      dotted={dotted}
      kept={kept}
      onDotted={onDotted}
      managed={managedEntries(path, start, onAsk)}
      onNavigate={(next) => onShow({ path: next, folder: true, size: 0 })}
      onOpenFile={(next, size, hidden) => onShow({ path: next, folder: false, size, hidden })}
    />
  );
}

export function FilePane({
  unit,
  shown,
  browsable,
  volume,
  notable,
  read,
  config,
  start,
  back,
  onPin,
  onAsk,
  onClose,
  onOpen,
}: {
  readonly unit: string;
  readonly shown: SelectedEntry;
  readonly browsable: boolean;
  /** null off-volume, undefined while the volume's settings are unavailable. */
  readonly volume: Schemas["Volume"] | null | undefined;
  readonly notable: Notable | undefined;
  readonly read: boolean;
  readonly config: Capability;
  readonly start: Capability;
  readonly back: ReactNode;
  readonly onPin: () => void;
  readonly onAsk: (asking: ManagePrompt) => void;
  readonly onClose: () => void;
  readonly onOpen: (path: string, size: number) => void;
}) {
  const managed = notable?.managed ?? null;
  const pin: Pin = { pinned: notable?.pinned === true, onToggle: onPin };
  return managed === null ? (
    <EditorWithKeys
      unit={unit}
      shown={shown}
      browsable={browsable}
      patch={notable?.patch ?? null}
      config={config}
      pin={pin}
      entries={untouched(read, notable) ? manageEntries(shown.path, start, onAsk) : []}
      back={back}
      onClose={onClose}
      onOpen={onOpen}
    />
  ) : (
    <ManagedInspector
      key={managed.id}
      onClose={onClose}
      unit={unit}
      file={managed}
      volume={volume}
      write={config}
      pin={pin}
      back={back}
    />
  );
}
