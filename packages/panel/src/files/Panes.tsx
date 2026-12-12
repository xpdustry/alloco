import type { ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu } from "../ui/Menu.tsx";
import { Browser } from "./Browser.tsx";
import { FileEditor } from "./FileEditor.tsx";
import { FilePath } from "./FilePath.tsx";
import { KeysAside, ManagedInspector, PinButton } from "./Inspectors.tsx";
import { managedEntries, OffVolume } from "./Manage.tsx";
import type { Notable } from "./notable.ts";
import { rootOf, untouched, type ManagePrompt, type SelectedEntry } from "./workspace.ts";

function Unreadable({
  path,
  managed,
  pin,
  back,
  onClose,
}: {
  readonly path: string;
  readonly managed: boolean;
  readonly pin: ReactNode;
  readonly back: ReactNode;
  readonly onClose: () => void;
}) {
  return (
    <section aria-label={path} className="flex min-h-0 min-w-0 flex-col">
      <div className="flex min-h-11 shrink-0 items-center gap-1 border-b px-2">
        {back}
        <FilePath path={path} />
        {pin}
        <Button size="icon-sm" variant="ghost" aria-label="Close file" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </div>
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
  back,
  onClose,
  onOpen,
}: {
  readonly unit: string;
  readonly shown: SelectedEntry;
  readonly browsable: boolean;
  readonly patch: Schemas["KeyPatch"] | null;
  readonly config: Capability;
  readonly pin: ReactNode;
  readonly back: ReactNode;
  readonly onClose: () => void;
  readonly onOpen: (path: string, size: number) => void;
}) {
  return (
    <div
      className={cn(
        "grid min-h-0 min-w-0 flex-1",
        patch === null ? "md:grid-rows-1" : "md:grid-rows-keys xl:grid-cols-keys xl:grid-rows-1",
      )}
    >
      {browsable && shown.hidden !== true ? (
        <FileEditor
          key={shown.path}
          unit={unit}
          path={shown.path}
          size={shown.size}
          actions={pin}
          back={back}
          onClose={onClose}
          onOpen={onOpen}
        />
      ) : (
        <Unreadable
          path={shown.path}
          managed={shown.hidden === true}
          pin={pin}
          back={back}
          onClose={onClose}
        />
      )}
      {patch === null ? null : <KeysAside unit={unit} patch={patch} write={config} />}
    </div>
  );
}

function FileActions({
  path,
  notable,
  read,
  config,
  onPin,
  onAsk,
}: {
  readonly path: string;
  readonly notable: Notable | undefined;
  readonly read: boolean;
  readonly config: Capability;
  readonly onPin: () => void;
  readonly onAsk: (asking: ManagePrompt) => void;
}) {
  return (
    <>
      <PinButton pinned={notable?.pinned === true} onToggle={onPin} />
      {untouched(read, notable) ? (
        <Menu
          label="More file actions"
          icon="more"
          align="end"
          entries={[
            {
              key: "keys",
              label: "Manage keys in this file…",
              icon: "key",
              disabled: !config.allowed,
              reason: config.reason,
              onSelect: () => onAsk({ kind: "keys", target: path, fixed: true }),
            },
          ]}
        />
      ) : null}
    </>
  );
}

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
  const pin = (
    <FileActions
      path={shown.path}
      notable={notable}
      read={read}
      config={start}
      onPin={onPin}
      onAsk={onAsk}
    />
  );
  return managed === null ? (
    <EditorWithKeys
      unit={unit}
      shown={shown}
      browsable={browsable}
      patch={notable?.patch ?? null}
      config={config}
      pin={pin}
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
      actions={pin}
      back={back}
    />
  );
}
