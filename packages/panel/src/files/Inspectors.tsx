import { useRef, useState, type ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { usePinned } from "../api/seen.ts";
import { useDeleteKeyPatch, usePreviewManagedFile } from "../api/storage.ts";
import { useShell } from "../navigation/shell.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { HeaderBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import type { MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { FileCode } from "./FileCode.tsx";
import { FileMenu, useCodeView, type CodeView, type Pin } from "./FileMenu.tsx";
import { FileHeader } from "./FilePath.tsx";
import { PatchDialog, PatchEntries } from "./KeyPatches.tsx";
import { EditFile, RemoveFile } from "./ManagedFiles.tsx";

type Inspecting = "edit" | "remove" | null;

function ManagedFacts({
  children,
  file,
  volume,
}: {
  readonly children: ReactNode;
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
              "Alloco fills in this file's variables and mounts it read-only before each start. Volume backups never include it."
            ) : (
              <>
                Alloco fills in this file's variables and overwrites the whole file before each
                start. Changes made on disk are lost.{" "}
                {volume === undefined
                  ? null
                  : volume.includeManagedFiles
                    ? "New volume backups include this file."
                    : "New volume backups exclude this file."}
              </>
            )}
          </PopoverContent>
        </Popover>
        {children}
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
  unit,
  volume,
  file,
  view,
}: {
  readonly file: Schemas["ManagedFile"];
  readonly view: CodeView;
  readonly unit: string;
  readonly volume: Schemas["Volume"] | null | undefined;
}) {
  const preview = usePreviewManagedFile(unit);
  const output = preview.data;
  return (
    <>
      <ManagedFacts file={file} volume={volume}>
        {file.large ? null : (
          <Button
            size="toolbar"
            variant="ghost"
            className="text-xs"
            loading={preview.isPending}
            onClick={() => (output ? preview.reset() : preview.mutate(file.content))}
          >
            <Icon name={output ? "code" : "eye"} />
            {output ? "Template" : "Preview"}
          </Button>
        )}
      </ManagedFacts>
      {output ? (
        <p role="status" className="border-b px-3 py-2 text-xs text-muted-foreground">
          Preview uses values from when you opened it.
          {output.containsSecret ? " Secrets are hidden." : null}
        </p>
      ) : null}
      <ProblemBanner error={preview.error} />
      {file.large ? (
        <p className="px-4 py-6 text-sm text-muted-foreground">
          This file is too large to preview. Use Edit to replace its contents.
        </p>
      ) : (
        <FileCode
          path={file.target}
          text={output?.content ?? file.content}
          templated={!output}
          view={view}
        />
      )}
    </>
  );
}

function InspectorDialog({
  unit,
  file,
  volume,
  asking,
  onDeleted,
  onClose,
}: {
  readonly unit: string;
  readonly file: Schemas["ManagedFile"];
  readonly volume: Schemas["Volume"] | null | undefined;
  readonly asking: Inspecting;
  readonly onDeleted: () => void;
  readonly onClose: () => void;
}) {
  switch (asking) {
    case "edit":
      return <EditFile unit={unit} file={file} onClose={onClose} />;
    case "remove":
      return (
        <RemoveFile
          unit={unit}
          file={file}
          volume={volume}
          onClose={onClose}
          onDeleted={onDeleted}
        />
      );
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
  readonly pin: Pin;
  readonly back: ReactNode;
  readonly onClose: () => void;
}) {
  const pane = useRef<HTMLElement>(null);
  const [asking, setAsking] = useState<Inspecting>(null);
  const view = useCodeView();
  const mobile = useShell() === "phone";
  // A phone header has no room for another button beside the path.
  const remove: ReadonlyArray<MenuEntry> = mobile
    ? [
        {
          key: "remove",
          label: "Stop managing this file…",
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
        <FileMenu
          pin={pin}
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
            aria-label="Stop managing this file"
            onClick={() => setAsking("remove")}
          >
            <Icon name="trash" />
          </GatedButton>
        )}
      </FileHeader>
      <ManagedContent key={file.revision} unit={unit} file={file} volume={volume} view={view} />
      <InspectorDialog
        unit={unit}
        file={file}
        volume={volume}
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
      <HeaderBar className="pr-2 pl-4 text-sm font-medium phone:pr-2">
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
