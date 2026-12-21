import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { filesQuery } from "../api/files.ts";
import { useShell } from "../navigation/shell.ts";
import { Button } from "../ui/Button.tsx";
import { HeaderBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { Dialogs, type Pending } from "./BrowserDialogs.tsx";
import { FolderPath } from "./FilePath.tsx";
import { FolderEntries } from "./FolderEntries.tsx";
import { useDropZone, useTransfers, useTransferState } from "./Transfers.tsx";
import { joinPath } from "./tree.ts";

type Entry = Schemas["FileEntry"];

/** A nested folder's path needs the room sooner than a root's. */
const iconOnly = (nested: boolean) =>
  nested ? "@max-md:w-8 @max-md:px-0" : "@max-xs:w-8 @max-xs:px-0";

function UploadButton({
  directory,
  gate,
  nested,
  mobile,
}: {
  readonly directory: string;
  readonly gate: Capability;
  readonly nested: boolean;
  readonly mobile: boolean;
}) {
  const { upload } = useTransfers();
  const busy = useTransferState((state) => state.running !== null);
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <Tooltip
        content={
          gate.allowed
            ? "Upload, or drop files on any folder. For a full server archive, use Import archive on the volume."
            : null
        }
      >
        <GatedButton
          gate={gate}
          size={mobile ? "toolbar-icon" : "toolbar"}
          variant={mobile ? "ghost" : "outline"}
          disabled={busy}
          aria-label="Upload"
          className={cn(!mobile && iconOnly(nested))}
          onClick={() => picker.current?.click()}
        >
          <Icon name="upload" />
          {mobile ? null : (
            <span className={nested ? "@max-md:hidden" : "@max-xs:hidden"}>Upload</span>
          )}
        </GatedButton>
      </Tooltip>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          upload(directory, files);
        }}
      />
    </>
  );
}

export function Browser({
  unit,
  root,
  path,
  write,
  dotted,
  kept,
  onDotted,
  onNavigate,
  onOpenFile,
  back,
  managed,
}: {
  readonly unit: string;
  readonly root: string;
  readonly path: string;
  readonly write: Capability;
  readonly dotted: boolean;
  readonly kept: ReadonlyArray<string>;
  readonly onDotted: () => void;
  readonly back?: ReactNode;
  readonly managed: ReadonlyArray<MenuEntry>;
  readonly onNavigate: (path: string) => void;
  readonly onOpenFile: (path: string, size: number, hidden: boolean) => void;
}) {
  const listing = useQuery(filesQuery(unit, path));
  // A dialog keeps the folder it was opened in: Back can change `path` under it.
  const [asked, setAsked] = useState<{ readonly directory: string; readonly pending: Pending }>({
    directory: path,
    pending: null,
  });
  const setPending = (pending: Pending) => setAsked({ directory: path, pending });
  const zone = useDropZone(path);
  const moving = useTransferState((state) => state.dragged.length > 0);
  const open = (entry: Entry) =>
    entry.type === "directory"
      ? onNavigate(joinPath(path, entry.name))
      : onOpenFile(joinPath(path, entry.name), entry.size, entry.managed === "hidden");
  const mobile = useShell() === "phone";
  const nested = path !== root;
  return (
    <section
      aria-label={path}
      className="@container relative flex min-h-0 min-w-0 flex-1 flex-col"
      {...zone.target}
    >
      <HeaderBar className="gap-1 px-2 phone:gap-0 phone:px-1">
        <FolderPath back={mobile ? null : back} root={root} path={path} onOpen={onNavigate} />
        <Tooltip content="Refresh folder">
          <Button
            size="toolbar-icon"
            variant="ghost"
            aria-label="Refresh"
            aria-busy={listing.isFetching}
            onClick={() => void listing.refetch()}
          >
            <Icon
              name="refresh"
              className={cn(listing.isFetching && "animate-spin motion-reduce:animate-none")}
            />
          </Button>
        </Tooltip>
        <Menu
          label="New"
          align="end"
          toolbar
          icon="plus"
          className={mobile ? undefined : iconOnly(nested)}
          trigger={
            mobile ? undefined : (
              <>
                <Icon name="plus" />
                <span
                  className={cn(
                    "inline-flex items-center gap-1",
                    nested ? "@max-md:hidden" : "@max-xs:hidden",
                  )}
                >
                  New
                  <Icon name="chevronDown" className="size-3.5" />
                </span>
              </>
            )
          }
          entries={[
            {
              key: "touch",
              icon: "file",
              label: "New file…",
              disabled: !write.allowed,
              reason: write.reason,
              onSelect: () => setPending({ kind: "touch" }),
            },
            {
              key: "mkdir",
              icon: "folderPlus",
              label: "New folder…",
              disabled: !write.allowed,
              reason: write.reason,
              onSelect: () => setPending({ kind: "mkdir" }),
            },
            ...managed,
          ]}
        />
        <UploadButton directory={path} gate={write} nested={nested} mobile={mobile} />
        {mobile ? back : null}
      </HeaderBar>
      <Loaded query={listing} className="m-3">
        {(data) => (
          <FolderEntries
            key={path}
            unit={unit}
            directory={path}
            listing={data}
            write={write}
            dotted={dotted}
            kept={kept}
            onDotted={onDotted}
            onOpen={open}
            onAct={setPending}
          />
        )}
      </Loaded>
      {zone.over ? (
        // Never covers the rows: the person may be on the way to a folder among them.
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-20 flex items-end justify-center rounded-md border-2 border-dashed border-primary bg-primary/5 p-4"
        >
          <span className="max-w-full truncate rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground">
            Drop to {moving ? "move" : "upload"} to {path}
          </span>
        </div>
      ) : null}
      <Dialogs
        unit={unit}
        root={root}
        directory={asked.directory}
        pending={asked.pending}
        onClose={() => setPending(null)}
        onCreated={(created) => onOpenFile(created, 0, false)}
      />
    </section>
  );
}
