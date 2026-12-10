import { Bytes } from "@alloco/contract/pure";
import { useState, type ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { usePinned } from "../api/seen.ts";
import { useDeleteKeyPatch } from "../api/storage.ts";
import { Badge } from "../ui/Badge.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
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
            size="icon-sm"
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
  onVolume,
  shared,
}: {
  readonly file: Schemas["ManagedFile"];
  readonly onVolume: boolean;
  readonly shared: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1.5 text-foreground">
        <Icon name="filePen" className="size-3.5" />
        Managed by alloco
      </span>
      <span>
        {onVolume
          ? "Written before each start. Excluded from volume backups."
          : "Read-only. Applied on each start."}
      </span>
      <span className="tabular-nums">{Bytes.format(file.bytes)}</span>
      {file.templated ? <Badge tone="info">Templated</Badge> : null}
      {file.executable ? <Badge tone="outline">Executable</Badge> : null}
      {onVolume && shared ? (
        <span className="basis-full">
          Servers sharing this volume can read the managed files stored in it, secrets included.
        </span>
      ) : null}
    </div>
  );
}

function ManagedContent({ file }: { readonly file: Schemas["ManagedFile"] }) {
  if (file.large) {
    return (
      <p className="px-4 py-6 text-sm text-muted-foreground">
        This file is too large to preview. Use Edit to replace its contents.
      </p>
    );
  }
  const lines = file.content.split("\n");
  return (
    <ScrollArea axis="both" className="flex-1">
      <div className="flex gap-4 py-2 pr-4 font-mono text-xs leading-5">
        <pre
          aria-hidden
          className="w-10 shrink-0 text-right text-muted-foreground tabular-nums select-none"
        >
          {lines.map((_, index) => index + 1).join("\n")}
        </pre>
        <pre className="min-w-0">{file.content}</pre>
      </div>
    </ScrollArea>
  );
}

function InspectorDialog({
  unit,
  file,
  asking,
  onClose,
}: {
  readonly unit: string;
  readonly file: Schemas["ManagedFile"];
  readonly asking: Inspecting;
  readonly onClose: () => void;
}) {
  switch (asking) {
    case "edit":
      return <EditFile unit={unit} file={file} onClose={onClose} />;
    case "remove":
      return <RemoveFile unit={unit} file={file} onClose={onClose} />;
    case null:
      return null;
  }
}

export function ManagedInspector({
  unit,
  file,
  onVolume,
  shared,
  write,
  actions,
  back,
}: {
  readonly unit: string;
  readonly file: Schemas["ManagedFile"];
  readonly onVolume: boolean;
  readonly shared: boolean;
  readonly write: Capability;
  readonly actions: ReactNode;
  readonly back: ReactNode;
}) {
  const [asking, setAsking] = useState<Inspecting>(null);
  return (
    <section aria-label={file.target} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-12 shrink-0 items-center gap-2 border-b pr-2 pl-3">
        {back}
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{file.target}</span>
        {actions}
        <GatedButton gate={write} size="sm" variant="ghost" onClick={() => setAsking("edit")}>
          <Icon name="edit" />
          Edit
        </GatedButton>
        <GatedButton
          gate={write}
          size="icon-sm"
          variant="ghost"
          aria-label="Delete managed file"
          onClick={() => setAsking("remove")}
        >
          <Icon name="trash" />
        </GatedButton>
      </div>
      <ManagedFacts file={file} onVolume={onVolume} shared={shared} />
      <ManagedContent file={file} />
      <InspectorDialog unit={unit} file={file} asking={asking} onClose={() => setAsking(null)} />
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
      <div className="flex min-h-12 shrink-0 items-center gap-2 border-b pr-2 pl-4 text-sm font-medium">
        <Icon name="key" className="text-muted-foreground" />
        Managed keys
        <Badge tone="neutral" className="tabular-nums">
          {patch.entries.length}
        </Badge>
        <GatedButton
          gate={write}
          size="sm"
          variant="ghost"
          className="ml-auto"
          onClick={() => setAsking("edit")}
        >
          <Icon name="edit" />
          Edit
        </GatedButton>
        <GatedButton
          gate={write}
          size="icon-sm"
          variant="ghost"
          aria-label="Stop managing these keys"
          onClick={() => setAsking("remove")}
        >
          <Icon name="trash" />
        </GatedButton>
      </div>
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
