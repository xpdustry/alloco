import { useRef, useState, type ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { usePinned } from "../api/seen.ts";
import { useDeleteKeyPatch } from "../api/storage.ts";
import { Badge } from "../ui/Badge.tsx";
import { HeaderBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import type { MenuEntry } from "../ui/Menu.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { FileCode } from "./FileCode.tsx";
import { FileMenu, useCodeView, type CodeView } from "./FileMenu.tsx";
import { FileHeader } from "./FilePath.tsx";
import { PatchDialog, PatchEntries } from "./KeyPatches.tsx";
import { EditFile, RemoveFile } from "./ManagedFiles.tsx";

export function PinButton({
  pinned,
  onToggle,
}: {
  readonly pinned: boolean;
  readonly onToggle: () => void;
}) {
  const label = pinned ? "Unpin file" : "Pin file";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="toolbar-icon"
            variant="ghost"
            aria-label={label}
            aria-pressed={pinned}
            className={pinned ? "text-foreground" : "text-muted-foreground"}
            onClick={onToggle}
          />
        }
      >
        <Icon name={pinned ? "pinOff" : "pin"} />
      </TooltipTrigger>
      <TooltipContent>{label}. Saved in this browser.</TooltipContent>
    </Tooltip>
  );
}

type Inspecting = "edit" | "remove" | null;

function ManagedFacts({
  file,
  volume,
}: {
  readonly file: Schemas["ManagedFile"];
  readonly volume: Schemas["Volume"] | null | undefined;
}) {
  return (
    <div className="shrink-0 text-xs">
      <div className="flex h-9 items-center gap-1 border-b px-2 text-2xs @xs:gap-1.5 @xs:px-3 @xs:text-xs @sm:gap-2">
        <Popover>
          <PopoverTrigger
            openOnHover
            delay={350}
            className="flex h-7 items-center gap-1 rounded-md whitespace-nowrap focus-ring"
          >
            <Icon name="filePen" className="mr-0.5 size-3.5 @max-sm:hidden" />
            <span>
              Managed<span className="@max-md:sr-only"> by alloco</span>
            </span>
            <Icon name="chevronDown" className="size-3 text-muted-foreground" />
          </PopoverTrigger>
          <PopoverContent
            aria-label="Managed file details"
            align="start"
            className="w-64 px-3 py-2 text-xs"
          >
            {volume === null ? (
              "Alloco mounts this file read-only each time the server starts."
            ) : (
              <>
                Alloco writes this file before each start.{" "}
                {volume === undefined
                  ? null
                  : volume.includeManagedFiles
                    ? "New volume backups include this file."
                    : "New volume backups exclude this file."}
              </>
            )}
          </PopoverContent>
        </Popover>
        {file.templated ? (
          <Badge tone="info" className="@max-xs:text-2xs">
            Templated
          </Badge>
        ) : null}
        {file.executable ? (
          <Badge tone="outline" className="@max-xs:text-2xs">
            Executable
          </Badge>
        ) : null}
        <span className="ml-auto text-muted-foreground">
          <DataSize bytes={file.bytes} />
        </span>
      </div>
      {volume && volume.shareGroupGid !== null ? (
        <p className="border-b px-3 py-2 text-muted-foreground">
          Other servers sharing this volume can read this file, including any secrets.
        </p>
      ) : null}
    </div>
  );
}

function ManagedContent({
  file,
  view,
}: {
  readonly file: Schemas["ManagedFile"];
  readonly view: CodeView;
}) {
  if (file.large) {
    return (
      <p className="px-4 py-6 text-sm text-muted-foreground">
        This file is too large to preview. Use Edit to replace its contents.
      </p>
    );
  }
  return <FileCode path={file.target} text={file.content} templated={file.templated} view={view} />;
}

function InspectorDialog({
  unit,
  file,
  asking,
  onDeleted,
  onClose,
}: {
  readonly unit: string;
  readonly file: Schemas["ManagedFile"];
  readonly asking: Inspecting;
  readonly onDeleted: () => void;
  readonly onClose: () => void;
}) {
  switch (asking) {
    case "edit":
      return <EditFile unit={unit} file={file} onClose={onClose} />;
    case "remove":
      return <RemoveFile unit={unit} file={file} onClose={onClose} onDeleted={onDeleted} />;
    case null:
      return null;
  }
}

export function ManagedInspector({
  unit,
  file,
  volume,
  write,
  pin,
  back,
  onClose,
}: {
  readonly unit: string;
  readonly file: Schemas["ManagedFile"];
  readonly volume: Schemas["Volume"] | null | undefined;
  readonly write: Capability;
  readonly pin: ReactNode;
  readonly back: ReactNode;
  readonly onClose: () => void;
}) {
  const pane = useRef<HTMLElement>(null);
  const [asking, setAsking] = useState<Inspecting>(null);
  const view = useCodeView();
  const mobile = useIsMobile();
  // A phone header has no room for another button beside the path.
  const remove: ReadonlyArray<MenuEntry> = mobile
    ? [
        {
          key: "remove",
          label: "Delete managed file…",
          icon: "trash",
          group: "managed",
          danger: true,
          disabled: !write.allowed,
          reason: write.reason,
          onSelect: () => setAsking("remove"),
        },
      ]
    : [];
  return (
    <section
      ref={pane}
      aria-label={file.target}
      className="@container flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <FileHeader path={file.target} back={back} onClose={onClose}>
        {pin}
        <FileMenu
          text={file.large ? null : view}
          entries={[...(file.large ? [] : view.entries), ...remove]}
        />
        <GatedButton
          gate={write}
          size={mobile ? "toolbar-icon" : "toolbar"}
          variant="ghost"
          aria-label="Edit"
          className={cn(!mobile && "@max-xs:w-8 @max-xs:px-0")}
          onClick={() => setAsking("edit")}
        >
          <Icon name="edit" />
          {mobile ? null : <span className="@max-xs:hidden">Edit</span>}
        </GatedButton>
        {mobile ? null : (
          <GatedButton
            gate={write}
            size="toolbar-icon"
            variant="ghost"
            aria-label="Delete managed file"
            onClick={() => setAsking("remove")}
          >
            <Icon name="trash" />
          </GatedButton>
        )}
      </FileHeader>
      <ManagedFacts file={file} volume={volume} />
      <ManagedContent file={file} view={view} />
      <InspectorDialog
        unit={unit}
        file={file}
        asking={asking}
        onClose={() => setAsking(null)}
        onDeleted={() => {
          // A pending deletion must not navigate away from a different file.
          if (pane.current) onClose();
        }}
      />
    </section>
  );
}

function RemovePatch({
  unit,
  patch,
  onClose,
}: {
  readonly unit: string;
  readonly patch: Schemas["KeyPatch"];
  readonly onClose: () => void;
}) {
  const remove = useDeleteKeyPatch(unit);
  const pinned = usePinned(patch);
  return (
    <ConfirmDialog
      title="Stop managing these keys?"
      confirmLabel="Stop managing"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() =>
        remove.mutate({ target: patch.target, revision: pinned.revision }, { onSuccess: onClose })
      }
    >
      <p>
        Stops updating {patch.entries.length === 1 ? "this key" : "these keys"} in{" "}
        <span className="font-mono text-xs">{patch.target}</span>. Existing values are unchanged.
      </p>
    </ConfirmDialog>
  );
}

export function KeysAside({
  unit,
  patch,
  write,
}: {
  readonly unit: string;
  readonly patch: Schemas["KeyPatch"];
  readonly write: Capability;
}) {
  const [asking, setAsking] = useState<"edit" | "remove" | null>(null);
  return (
    <aside
      aria-label="Managed keys"
      className="flex min-h-0 min-w-0 flex-col border-t xl:border-t-0 xl:border-l"
    >
      <HeaderBar className="pr-2 pl-4 text-sm font-medium max-md:pr-2">
        <Icon name="key" className="text-muted-foreground" />
        Managed keys
        <Badge tone="neutral" className="tabular-nums">
          {patch.entries.length}
        </Badge>
        <div className="ml-auto flex shrink-0 toolbar-icons">
          <GatedButton
            gate={write}
            size="toolbar"
            variant="ghost"
            onClick={() => setAsking("edit")}
          >
            <Icon name="edit" />
            Edit
          </GatedButton>
          <GatedButton
            gate={write}
            size="toolbar-icon"
            variant="ghost"
            aria-label="Stop managing these keys"
            onClick={() => setAsking("remove")}
          >
            <Icon name="trash" />
          </GatedButton>
        </div>
      </HeaderBar>
      <ScrollArea className="flex-1">
        <div className="px-4">
          <PatchEntries patch={patch} />
        </div>
      </ScrollArea>
      <p className="mt-auto shrink-0 border-t px-4 py-2.5 text-xs text-muted-foreground">
        Applied on each start ({patch.format}). Other keys are unchanged.
      </p>
      {asking === "edit" ? (
        <PatchDialog unit={unit} patch={patch} onClose={() => setAsking(null)} />
      ) : null}
      {asking === "remove" ? (
        <RemovePatch unit={unit} patch={patch} onClose={() => setAsking(null)} />
      ) : null}
    </aside>
  );
}
