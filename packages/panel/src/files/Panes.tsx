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
import { KeysAside, ManagedInspector, PinButton } from "./Inspectors.tsx";
import { ManageMenu, OffVolume } from "./Manage.tsx";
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
      <div className="flex min-h-12 shrink-0 items-center gap-2 border-b pr-2 pl-3">
        {back}
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{path}</span>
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
      actions={<ManageMenu folder={path} config={start} onAsk={onAsk} />}
      onNavigate={(next) => onShow({ path: next, folder: true, size: 0 })}
      onOpenFile={(next, size, hidden) => onShow({ path: next, folder: false, size, hidden })}
    />
  );
}

export function FilePane({
  unit,
  shown,
  browsable,
  onVolume,
  shared,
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
  readonly onVolume: boolean;
  /** Whether the file's volume is shared between servers, which can all read it. */
  readonly shared: boolean;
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
      unit={unit}
      file={managed}
      onVolume={onVolume}
      shared={shared}
      write={config}
      actions={pin}
      back={back}
    />
  );
}
