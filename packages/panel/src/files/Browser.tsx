import { Bytes } from "@alloco/contract/pure";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type DragEvent, type ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  alreadyExists,
  ANY_VERSION,
  filesQuery,
  landingUnknown,
  useUpload,
  type SaveBase,
} from "../api/files.ts";
import { keys } from "../api/keys.ts";
import { isStale, ProblemError, problemText } from "../api/problem.ts";
import { Button } from "../ui/Button.tsx";
import { HeaderBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { Dialogs, type Pending } from "./BrowserDialogs.tsx";
import { FolderPath } from "./FilePath.tsx";
import { FolderEntries } from "./FolderEntries.tsx";
import { progressOf, sameEntry } from "./listing.ts";
import { joinPath } from "./tree.ts";

type Entry = Schemas["FileEntry"];

/** Re-lists the folder on confirm so If-Match: * only overwrites an unchanged entry without downloading the file. */
function ReplaceDialog({
  unit,
  directory,
  file,
  over,
  onRelisted,
  onReplace,
  onClose,
}: {
  readonly unit: string;
  readonly directory: string;
  readonly file: File;
  readonly over: Entry | undefined;
  readonly onRelisted: (over: Entry | undefined) => void;
  readonly onReplace: (base: SaveBase) => void;
  readonly onClose: () => void;
}) {
  const path = joinPath(directory, file.name);
  const client = useQueryClient();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const replace = async () => {
    setChecking(true);
    setError(null);
    try {
      const fresh = await client.fetchQuery({
        ...filesQuery(unit, directory),
        staleTime: 0,
        networkMode: "always",
      });
      setChecking(false);
      const now = fresh.entries.find((entry) => entry.name === file.name);
      if (now === undefined && over !== undefined) {
        // Target was deleted while the dialog was open; create it safely without overwriting anything new.
        onReplace({ createOnly: true });
      } else if (now === undefined || sameEntry(over, now)) {
        // Entry still matches what the user confirmed (or lies past the listing page limit).
        onReplace(ANY_VERSION);
      } else {
        onRelisted(now);
      }
    } catch (cause) {
      setChecking(false);
      setError(cause);
    }
  };
  return (
    <ConfirmDialog
      title={`Replace ${file.name}?`}
      confirmLabel="Replace"
      pending={checking}
      error={error}
      onClose={onClose}
      onConfirm={() => void replace()}
    >
      <p>
        <span className="font-mono text-xs wrap-anywhere text-foreground">{path}</span>{" "}
        {over === undefined ? (
          "already exists."
        ) : (
          <>
            already exists ({Bytes.format(over.size)}, modified <Time at={over.modifiedAt} />
            ).
          </>
        )}{" "}
        Uploading replaces it with {Bytes.format(file.size)} from your computer.
      </p>
    </ConfirmDialog>
  );
}

interface Asking {
  readonly file: File;
  readonly over: Entry | undefined;
  readonly rest: ReadonlyArray<File>;
  readonly round: number;
}

/** Uploads files one at a time, asking before replacing each that already exists. */
const useUploads = (unit: string, folder: string) => {
  // A later replacement prompt must still refer to the folder where the batch started.
  const [destination, setDestination] = useState<string | null>(null);
  const directory = destination ?? folder;
  const client = useQueryClient();
  const upload = useUpload(unit);
  const [progress, setProgress] = useState<string | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const listed = useQuery(filesQuery(unit, directory)).data?.entries;
  const relisted = async (name: string) => {
    const fresh = await client
      .fetchQuery({ ...filesQuery(unit, directory), staleTime: 0 })
      .catch(() => undefined);
    return fresh?.entries.find((entry) => entry.name === name);
  };
  const ask = (file: File, over: Entry | undefined, rest: ReadonlyArray<File>) =>
    setAsking((last) => ({ file, over, rest, round: (last?.round ?? 0) + 1 }));
  const start = (file: File, base: SaveBase, rest: ReadonlyArray<File>) => {
    setProgress(file.name);
    const count = rest.length === 0 ? "" : ` (${rest.length} more)`;
    void upload
      .mutateAsync({
        path: joinPath(directory, file.name),
        file,
        base,
        onProgress: (sent) => setProgress(`${progressOf(sent, file.size)} of ${file.name}${count}`),
        onLanding: () => setProgress(`Finishing${count}`),
      })
      .then(
        () => {
          setProgress(null);
          run(rest);
        },
        (error: unknown) => {
          setProgress(null);
          if (!alreadyExists(error) && !isStale(error)) {
            if (landingUnknown(error)) {
              toast(
                "danger",
                `Could not confirm ${file.name} was uploaded`,
                "The node accepted it, then its progress could not be read. Refresh to see whether it is there.",
              );
            } else {
              // A body alloco did not write (a proxy's error page) is not shown.
              const detail =
                error instanceof ProblemError && error.problem.type !== "boundary"
                  ? error.detail
                  : null;
              toast("danger", `Could not upload ${file.name}`, detail ?? problemText(error));
            }
            run(rest);
            return;
          }
          void client.invalidateQueries({
            queryKey: keys.fileContent(unit, joinPath(directory, file.name)),
          });
          void relisted(file.name).then((over) => ask(file, over, rest));
        },
      );
  };
  const run = (files: ReadonlyArray<File>) => {
    const [file, ...rest] = files;
    if (file === undefined) {
      setDestination(null);
      setProgress(null);
      return;
    }
    const over = listed?.find((entry) => entry.name === file.name);
    if (over === undefined) start(file, { createOnly: true }, rest);
    else ask(file, over, rest);
  };
  const dialog =
    asking === null ? null : (
      <ReplaceDialog
        key={asking.round}
        unit={unit}
        directory={directory}
        file={asking.file}
        over={asking.over}
        onRelisted={(over) => ask(asking.file, over, asking.rest)}
        onClose={() => {
          setAsking(null);
          run(asking.rest);
        }}
        onReplace={(base) => {
          setAsking(null);
          start(asking.file, base, asking.rest);
        }}
      />
    );
  return {
    run: (files: ReadonlyArray<File>) => {
      if (destination !== null) return;
      setDestination(folder);
      run(files);
    },
    busy: destination !== null,
    progress,
    dialog,
  };
};

type Uploads = ReturnType<typeof useUploads>;

/** A nested folder's path needs the room sooner than a root's. */
const iconOnly = (nested: boolean) =>
  nested ? "@max-md:w-8 @max-md:px-0" : "@max-xs:w-8 @max-xs:px-0";

function UploadButton({
  uploads,
  gate,
  nested,
  mobile,
}: {
  readonly uploads: Uploads;
  readonly gate: Capability;
  readonly nested: boolean;
  readonly mobile: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <Tooltip
        content={
          gate.allowed
            ? "Upload or drop files here. For a full server archive, use Import archive on the volume."
            : null
        }
      >
        <GatedButton
          gate={gate}
          size={mobile ? "toolbar-icon" : "toolbar"}
          variant={mobile ? "ghost" : "outline"}
          disabled={uploads.busy}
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
          uploads.run(files);
        }}
      />
      {uploads.dialog}
    </>
  );
}

const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");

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
  const [pending, setPending] = useState<Pending>(null);
  const uploads = useUploads(unit, path);
  const [dropping, setDropping] = useState(false);
  const accepts = (event: DragEvent) => write.allowed && carriesFiles(event);
  const open = (entry: Entry) =>
    entry.type === "directory"
      ? onNavigate(joinPath(path, entry.name))
      : onOpenFile(joinPath(path, entry.name), entry.size, entry.managed === "hidden");
  const mobile = useIsMobile();
  const nested = path !== root;
  return (
    <section
      aria-label={path}
      className="@container relative flex min-h-0 min-w-0 flex-1 flex-col"
      onDragOver={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        if (!uploads.busy) setDropping(true);
      }}
      onDragLeave={(event) => {
        const into = event.relatedTarget;
        if (!(into instanceof Node && event.currentTarget.contains(into))) setDropping(false);
      }}
      onDrop={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        setDropping(false);
        if (!uploads.busy) uploads.run([...event.dataTransfer.files]);
      }}
    >
      <HeaderBar className="gap-1 px-2 max-md:gap-0 max-md:px-1">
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
        <UploadButton uploads={uploads} gate={write} nested={nested} mobile={mobile} />
        {mobile ? back : null}
      </HeaderBar>
      {uploads.busy && uploads.progress !== null ? (
        <p role="status" className="truncate border-b px-3 py-1.5 text-xs tabular-nums">
          {uploads.progress}
        </p>
      ) : null}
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
      {dropping ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-md border-2 border-dashed border-primary bg-background/80 text-sm font-medium"
        >
          Drop to upload to {path}
        </div>
      ) : null}
      <Dialogs
        unit={unit}
        directory={path}
        pending={pending}
        onClose={() => setPending(null)}
        onCreated={(created) => onOpenFile(created, 0, false)}
      />
    </section>
  );
}
