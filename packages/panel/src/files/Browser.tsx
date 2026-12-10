import { Bytes } from "@alloco/contract/pure";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, FilePlus } from "lucide-react";
import { useRef, useState, type DragEvent, type ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  alreadyExists,
  ANY_VERSION,
  filesQuery,
  replacedEntries,
  useExtractArchive,
  landingUnknown,
  useUpload,
  type SaveBase,
} from "../api/files.ts";
import { keys } from "../api/keys.ts";
import { isStale, ProblemError, problemText } from "../api/problem.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Table, Td, Tr } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu } from "../ui/Menu.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Dialogs, type Pending } from "./BrowserDialogs.tsx";
import { downloadAs } from "./download.ts";
import { EntryGlyph } from "./Glyph.tsx";
import type { Shape } from "./glyphs.ts";
import { crumbsOf, entryActions, progressOf, sameEntry, sorted, visibleOf } from "./listing.ts";
import { joinPath } from "./tree.ts";

type Entry = Schemas["FileEntry"];

const SHAPES: Readonly<Record<Schemas["FileEntryType"], Shape>> = {
  directory: "folder",
  file: "file",
  symlink: "link",
  other: "file",
};

function Crumbs({
  root,
  label = root,
  path,
  onOpen,
}: {
  readonly root: string;
  readonly label?: string;
  readonly path: string;
  readonly onOpen: (path: string) => void;
}) {
  const steps = crumbsOf(root, path);
  return (
    <nav
      aria-label="Folder path"
      className="flex min-w-0 flex-wrap items-center gap-1 font-mono text-xs"
    >
      <button type="button" className="rounded px-1 hover:bg-accent" onClick={() => onOpen(root)}>
        {label}
      </button>
      {steps.map((step) => (
        <span key={step.to} className="flex min-w-0 items-center gap-1">
          <Icon name="chevronRight" className="size-3 shrink-0 text-muted-foreground" />
          <button
            type="button"
            className="min-w-0 rounded px-1 text-left wrap-anywhere hover:bg-accent"
            onClick={() => onOpen(step.to)}
          >
            {step.part}
          </button>
        </span>
      ))}
    </nav>
  );
}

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
const useUploads = (unit: string, directory: string) => {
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
    const count = rest.length === 0 ? "" : ` (${rest.length} more)`;
    void upload
      .mutateAsync({
        path: joinPath(directory, file.name),
        file,
        base,
        onProgress: (sent) => setProgress(`${progressOf(sent, file.size)}${count}`),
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
    if (file === undefined) return;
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
  return { run, busy: upload.isPending || asking !== null, progress, dialog };
};

type Uploads = ReturnType<typeof useUploads>;

function UploadButton({ uploads, gate }: { readonly uploads: Uploads; readonly gate: Capability }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <GatedButton
        gate={gate}
        size="sm"
        loading={uploads.busy}
        onClick={() => picker.current?.click()}
      >
        <Icon name="upload" />
        {uploads.progress ?? "Upload"}
      </GatedButton>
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

function Row({
  unit,
  directory,
  entry,
  write,
  modes,
  onOpen,
  onAct,
}: {
  readonly unit: string;
  readonly directory: string;
  readonly entry: Entry;
  readonly write: Capability;
  readonly modes: boolean;
  readonly onOpen: (entry: Entry) => void;
  readonly onAct: (pending: Pending) => void;
}) {
  const path = joinPath(directory, entry.name);
  const extract = useExtractArchive(unit);
  return (
    <Tr>
      <Td className="min-w-44">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            className="flex min-w-0 items-center gap-2 rounded-sm text-left focus-ring hover:underline"
            onClick={() => onOpen(entry)}
          >
            <EntryGlyph shape={SHAPES[entry.type]} name={entry.name} />
            <span className="min-w-0 font-mono text-xs">{entry.name}</span>
            {entry.managed === undefined ? null : <Badge tone="outline">Managed</Badge>}
          </button>
          {extract.isPending ? (
            <span
              role="status"
              className="flex shrink-0 animate-grace-in items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground opacity-0"
            >
              <Spinner className="size-3" />
              Extracting…
            </span>
          ) : null}
        </div>
      </Td>
      <Td className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        {entry.type === "directory" || entry.managed === "hidden" ? "" : Bytes.format(entry.size)}
      </Td>
      <Td className="text-xs whitespace-nowrap text-muted-foreground">
        <Time at={entry.modifiedAt} />
      </Td>
      {modes ? (
        <Td className="font-mono text-xs whitespace-nowrap text-muted-foreground">{entry.mode}</Td>
      ) : null}
      <Td className="text-right">
        <Menu
          label={`Actions for ${entry.name}`}
          align="end"
          entries={entryActions(
            entry,
            write,
            {
              download: () => downloadAs(unit, path, entry.name),
              extract: () => {
                if (extract.isPending) return;
                extract.mutate(
                  { archive: path, into: directory, replace: false },
                  {
                    onError: (error) => {
                      const entries = replacedEntries(error);
                      if (entries !== null) onAct({ kind: "extract", entry, entries });
                    },
                  },
                );
              },
              compress: () => onAct({ kind: "compress", entry }),
              rename: () => onAct({ kind: "rename", entry }),
              remove: () => onAct({ kind: "delete", entry }),
            },
            extract.isPending,
          )}
        />
      </Td>
    </Tr>
  );
}

const items = (count: number) => `${count} hidden item${count === 1 ? "" : "s"}`;

function ModesToggle({
  shown,
  onToggle,
}: {
  readonly shown: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-pressed={shown}
      className="ml-auto text-xs font-normal text-muted-foreground hover:text-foreground"
      onClick={onToggle}
    >
      {shown ? "Hide permissions" : "Show permissions"}
    </Button>
  );
}

function DotToggle({
  dotted,
  count,
  onDotted,
}: {
  readonly dotted: boolean;
  readonly count: number;
  readonly onDotted: () => void;
}) {
  return (
    <Button
      size="sm"
      variant="ghost"
      className="text-xs font-normal text-muted-foreground hover:text-foreground"
      onClick={onDotted}
    >
      {dotted ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
      {dotted ? "Hide" : "Show"} {items(count)}
    </Button>
  );
}

function Truncated({
  listing,
}: {
  readonly listing: Pick<Schemas["FileListing"], "entries" | "truncated">;
}) {
  return listing.truncated ? (
    <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
      {`Showing the first ${listing.entries.length.toLocaleString("en")} entries. This folder contains more items than can be listed at once.`}
    </p>
  ) : null;
}

function Entries({
  unit,
  directory,
  listing,
  write,
  dotted,
  kept,
  onDotted,
  onOpen,
  onAct,
}: {
  readonly unit: string;
  readonly directory: string;
  readonly listing: Schemas["FileListing"];
  readonly write: Capability;
  readonly dotted: boolean;
  readonly kept: ReadonlyArray<string>;
  readonly onDotted: () => void;
  readonly onOpen: (entry: Entry) => void;
  readonly onAct: (pending: Pending) => void;
}) {
  const { entries, hidden, dotCount } = visibleOf(listing.entries, directory, dotted, kept);
  const [modes, setModes] = useState(false);
  const toggle = <DotToggle dotted={dotted} count={dotCount} onDotted={onDotted} />;
  if (entries.length === 0) {
    return hidden === 0 ? (
      <EmptyState icon="folder" title="This folder is empty" />
    ) : (
      <>
        <EmptyState
          icon="folder"
          title={
            listing.truncated
              ? `Only hidden items in the first ${listing.entries.length.toLocaleString("en")} entries`
              : "Only hidden items in this folder"
          }
          action={toggle}
        >
          Hidden files and folders start with a dot.
        </EmptyState>
        <Truncated listing={listing} />
      </>
    );
  }
  return (
    <>
      <Table
        columns={[
          "Name",
          "Size",
          "Modified",
          ...(modes ? ["Mode"] : []),
          { label: "Actions", hidden: true },
        ]}
      >
        {sorted(entries).map((entry) => (
          <Row
            key={entry.name}
            unit={unit}
            directory={directory}
            entry={entry}
            write={write}
            modes={modes}
            onOpen={onOpen}
            onAct={onAct}
          />
        ))}
      </Table>
      <div className="flex border-t border-border px-1.5 py-1">
        {dotCount === 0 ? null : toggle}
        <ModesToggle shown={modes} onToggle={() => setModes(!modes)} />
      </div>
      <Truncated listing={listing} />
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
  actions,
}: {
  readonly unit: string;
  readonly root: string;
  readonly path: string;
  readonly write: Capability;
  readonly dotted: boolean;
  readonly kept: ReadonlyArray<string>;
  readonly onDotted: () => void;
  readonly back?: ReactNode;
  readonly actions?: ReactNode;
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
  return (
    <section
      aria-label={path}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      onDragOver={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(event) => {
        const into = event.relatedTarget;
        if (!(into instanceof Node && event.currentTarget.contains(into))) setDropping(false);
      }}
      onDrop={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        setDropping(false);
        uploads.run([...event.dataTransfer.files]);
      }}
    >
      <div className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border py-1.5 pr-2 pl-3">
        <span className="flex min-w-0 items-center gap-1">
          {back}
          <Crumbs root={root} path={path} onOpen={onNavigate} />
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="icon-sm"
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
          <GatedButton gate={write} size="sm" onClick={() => setPending({ kind: "touch" })}>
            <FilePlus />
            New file
          </GatedButton>
          <GatedButton gate={write} size="sm" onClick={() => setPending({ kind: "mkdir" })}>
            <Icon name="folderPlus" />
            New folder
          </GatedButton>
          <UploadButton uploads={uploads} gate={write} />
          {actions}
        </div>
      </div>
      {/* Keeps spinner margins inside the content box so loading never triggers spurious overflow. */}
      <ScrollArea className="flex-1" viewportClassName="*:flow-root">
        <Loaded query={listing} className="m-3">
          {(data) => (
            <Entries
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
      </ScrollArea>
      {write.allowed ? (
        <p className="shrink-0 border-t border-border px-3 py-2 text-xs text-muted-foreground">
          Drop files here to upload them. To bring a world, upload it as a .zip, then choose Extract
          here from its menu.
        </p>
      ) : null}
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
