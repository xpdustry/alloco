import { Archives } from "@alloco/contract/pure";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import {
  filesQuery,
  useCompressArchive,
  useExtractArchive,
  blockedByModes,
  useDeleteFile,
  useDeleteFiles,
  useMakeDirectory,
  useRenameFile,
  useWriteFile,
  alreadyExists,
  type PathFailure,
} from "../api/files.ts";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input, Select } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { toast } from "../ui/Toaster.tsx";
import {
  archiveCheck,
  formatOf,
  replaceLabel,
  submitLabel,
  type ArchiveFormat,
} from "./archive.ts";
import { itemsOf, newNameProblem } from "./listing.ts";
import { MoveDialog } from "./MoveDialog.tsx";
import { relisted } from "./selection.ts";
import { joinPath } from "./tree.ts";

type Entry = Schemas["FileEntry"];

export type Pending =
  | { readonly kind: "rename" | "delete" | "compress"; readonly entry: Entry }
  | { readonly kind: "extract"; readonly entry: Entry; readonly entries: number }
  | { readonly kind: "deleteMany" | "move"; readonly entries: ReadonlyArray<Entry> }
  | { readonly kind: "mkdir" | "touch" }
  | null;

interface DialogProps {
  readonly unit: string;
  /** The volume's mount point. */
  readonly root: string;
  readonly directory: string;
  readonly onClose: () => void;
  readonly onCreated: (path: string) => void;
}

function EntryNameDialog({
  unit,
  directory,
  title,
  initial = "",
  placeholder,
  submitLabel: label,
  pending,
  error,
  onSubmit,
  onClose,
}: Omit<DialogProps, "onCreated" | "root"> & {
  readonly title: ReactNode;
  readonly initial?: string;
  readonly placeholder?: string;
  readonly submitLabel: string;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onSubmit: (name: string) => void;
}) {
  const formId = useId();
  const listing = useQuery(filesQuery(unit, directory));
  const [name, setName] = useState(initial);
  const trimmed = name.trim();
  const others = listing.data?.entries.filter((entry) => entry.name !== initial);
  const problem = newNameProblem(name, others);
  const ready = problem === null && trimmed !== initial;
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      dismissible={!pending}
      footer={
        <>
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="default" type="submit" form={formId} loading={pending} disabled={!ready}>
            {label}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) onSubmit(trimmed);
        }}
      >
        <Field
          label="Name"
          error={trimmed === "" ? null : problem}
          hint={<span className="font-mono wrap-anywhere">{joinPath(directory, trimmed)}</span>}
        >
          {(id, note) => (
            <Input
              id={id}
              data-autofocus
              className="font-mono"
              placeholder={placeholder}
              aria-describedby={note}
              aria-invalid={(trimmed !== "" && problem !== null) || undefined}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          )}
        </Field>
        <ProblemBanner error={error} />
      </form>
    </Dialog>
  );
}

function MkdirDialog({ unit, directory, onClose }: DialogProps) {
  const mkdir = useMakeDirectory(unit);
  return (
    <EntryNameDialog
      unit={unit}
      directory={directory}
      title="New folder"
      submitLabel="Create folder"
      pending={mkdir.isPending}
      error={mkdir.error}
      onClose={onClose}
      onSubmit={(name) => mkdir.mutate(joinPath(directory, name), { onSuccess: onClose })}
    />
  );
}

function TouchDialog({ unit, directory, onClose, onCreated }: DialogProps) {
  const write = useWriteFile(unit);
  return (
    <EntryNameDialog
      unit={unit}
      directory={directory}
      title="New file"
      placeholder="server.properties"
      submitLabel="Create file"
      pending={write.isPending}
      error={write.error}
      onClose={onClose}
      onSubmit={(name) => {
        const path = joinPath(directory, name);
        write.mutate(
          { path, content: new Uint8Array(), base: { createOnly: true } },
          {
            onSuccess: () => {
              onClose();
              onCreated(path);
            },
          },
        );
      }}
    />
  );
}

export function SaveAsDialog({
  unit,
  directory,
  content,
  onClose,
  onSaved,
}: {
  readonly unit: string;
  readonly directory: string;
  readonly content: Uint8Array<ArrayBuffer>;
  readonly onClose: () => void;
  readonly onSaved: (path: string, size: number) => void;
}) {
  const write = useWriteFile(unit);
  return (
    <EntryNameDialog
      unit={unit}
      directory={directory}
      title="Save as new file"
      submitLabel="Save"
      pending={write.isPending}
      error={write.error}
      onClose={onClose}
      onSubmit={(name) => {
        const path = joinPath(directory, name);
        write.mutate(
          { path, content, base: { createOnly: true } },
          {
            onSuccess: () => {
              onClose();
              onSaved(path, content.byteLength);
            },
          },
        );
      }}
    />
  );
}

function RenameDialog({
  unit,
  directory,
  entry,
  onClose,
}: DialogProps & { readonly entry: Entry }) {
  const rename = useRenameFile(unit);
  return (
    <EntryNameDialog
      unit={unit}
      directory={directory}
      title={<span className="wrap-anywhere">Rename {entry.name}</span>}
      initial={entry.name}
      submitLabel="Rename"
      pending={rename.isPending}
      error={rename.error}
      onClose={onClose}
      onSubmit={(name) =>
        rename.mutate(
          { from: joinPath(directory, entry.name), to: joinPath(directory, name) },
          { onSuccess: onClose },
        )
      }
    />
  );
}

const NOUNS: Readonly<Record<Schemas["FileEntryType"], string>> = {
  directory: "Delete this folder?",
  file: "Delete this file?",
  symlink: "Delete this symlink?",
  other: "Delete this item?",
};

const DELETES: Readonly<Record<Schemas["FileEntryType"], string>> = {
  directory: "Deletes this folder and its contents. Recovery requires a backup.",
  file: "Deletes this file. Recovery requires a backup.",
  symlink: "Deletes this symlink. Its target is unchanged.",
  other: "Deletes this item. Recovery requires a backup.",
};

function DeleteDialog({
  unit,
  directory,
  entry,
  onClose,
}: DialogProps & { readonly entry: Entry }) {
  const remove = useDeleteFile(unit);
  const path = joinPath(directory, entry.name);
  const blocked = blockedByModes(remove.error);
  return (
    <ConfirmDialog
      title={NOUNS[entry.type]}
      confirmLabel={blocked ? "Try again" : "Delete"}
      pending={remove.isPending}
      error={blocked ? null : remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate(joinPath(directory, entry.name), { onSuccess: onClose })}
    >
      <p>
        <span className="font-mono text-xs wrap-anywhere text-foreground">
          {joinPath(directory, entry.name)}
        </span>
      </p>
      <p>{DELETES[entry.type]}</p>
      {blocked ? (
        <ProblemBanner
          title="Some files could not be deleted"
          hint={`The entries below remain. Other entries were deleted. Their folders need owner write and execute permissions. Run chmod -R u+rwX ${path} in the server's shell, then retry.`}
          error={remove.error}
        />
      ) : null}
    </ConfirmDialog>
  );
}

const useDeleteMany = (
  unit: string,
  directory: string,
  picked: ReadonlyArray<Entry>,
  onClose: () => void,
) => {
  const client = useQueryClient();
  const remove = useDeleteFiles(unit);
  const [done, setDone] = useState(0);
  const [entries, setEntries] = useState(picked);
  const [failures, setFailures] = useState<ReadonlyArray<PathFailure>>([]);
  const [changed, setChanged] = useState(false);
  const [checking, setChecking] = useState(false);
  const [unlisted, setUnlisted] = useState<unknown>(null);
  const pending = checking || remove.isPending;
  const failed = !pending && failures.length > 0;
  const removeAll = (now: ReadonlyArray<Entry>) => {
    setDone(0);
    remove.mutate(
      { paths: now.map((entry) => joinPath(directory, entry.name)), onProgress: setDone },
      {
        onSuccess: (left) => {
          setFailures(left);
          if (left.length > 0) {
            const paths = new Set(left.map((failure) => failure.path));
            setEntries(now.filter((entry) => paths.has(joinPath(directory, entry.name))));
            return;
          }
          toast("success", `Deleted ${itemsOf(now.length)}`);
          onClose();
        },
      },
    );
  };
  /** Lists the folder again first, so only what the dialog shows is deleted. */
  const submit = async () => {
    setChecking(true);
    setUnlisted(null);
    try {
      const listing = await client.fetchQuery({
        ...filesQuery(unit, directory),
        staleTime: 0,
        networkMode: "always",
      });
      const now = relisted(entries, listing);
      setEntries(now.entries);
      setChanged(now.changed);
      setFailures([]);
      if (now.entries.length === 0) {
        toast("info", "These items were already deleted");
        onClose();
      } else if (!now.changed) {
        removeAll(now.entries);
      }
    } catch (cause) {
      setUnlisted(cause);
    } finally {
      setChecking(false);
    }
  };
  const refusal = failed ? failures.find((failure) => failure.error !== null)?.error : null;
  const blocked = blockedByModes(refusal);
  return {
    entries,
    changed,
    pending,
    failed,
    submit,
    /** Which item is being deleted, from 1, or null while none is. */
    current: remove.isPending ? Math.min(done + 1, entries.length) : null,
    blocked: blocked ? refusal : null,
    error: unlisted ?? (blocked ? null : refusal) ?? remove.error,
  };
};

function DeleteManyDialog({
  unit,
  directory,
  entries: picked,
  onClose,
}: DialogProps & { readonly entries: ReadonlyArray<Entry> }) {
  const { entries, changed, pending, failed, submit, current, blocked, error } = useDeleteMany(
    unit,
    directory,
    picked,
    onClose,
  );
  const count = itemsOf(entries.length);
  const folders = entries.some((entry) => entry.type === "directory");
  return (
    <ConfirmDialog
      title={failed ? `${count} could not be deleted` : `Delete ${count}?`}
      confirmLabel={failed ? "Try again" : "Delete"}
      cancelLabel={failed ? "Close" : "Cancel"}
      pending={pending}
      error={error}
      onClose={onClose}
      onConfirm={() => void submit()}
    >
      <ul
        aria-label="Items to delete"
        // A long list scrolls, which the keyboard must reach.
        tabIndex={0}
        className="max-h-40 overflow-y-auto rounded-md border px-3 py-2 font-mono text-xs text-foreground focus-ring"
      >
        {entries.map((entry) => (
          <li key={entry.name} className="py-0.5 wrap-anywhere">
            {entry.type === "directory" ? `${entry.name}/` : entry.name}
          </li>
        ))}
      </ul>
      {changed ? (
        <p role="alert" className="text-foreground">
          Some of these changed type since you selected them. Check the list, then confirm again.
        </p>
      ) : null}
      {current !== null ? (
        <p role="status" className="tabular-nums">
          Deleting {current} of {entries.length}…
        </p>
      ) : (
        <p>
          {folders ? "Folders are deleted with their contents. " : ""}Recovery requires a backup.
        </p>
      )}
      <ProblemBanner
        title="Permissions blocked some deletions"
        hint="Folders need owner write and execute permissions. Run chmod -R u+rwX on them in the server's shell, then retry."
        error={blocked}
      />
    </ConfirmDialog>
  );
}

function ExtractDialog({
  unit,
  directory,
  entry,
  entries,
  onClose,
}: DialogProps & { readonly entry: Entry; readonly entries: number }) {
  const extract = useExtractArchive(unit, true);
  const items = entries === 1 ? "1 item" : `${entries} items`;
  return (
    <ConfirmDialog
      title={`Replace ${items} with archive contents?`}
      confirmLabel="Replace and extract"
      pending={extract.isPending}
      error={extract.error}
      onClose={onClose}
      onConfirm={() =>
        extract.mutate(
          { archive: joinPath(directory, entry.name), into: directory, replace: true },
          { onSuccess: onClose },
        )
      }
    >
      <p>
        Extracting{" "}
        <span className="font-mono text-xs wrap-anywhere text-foreground">{entry.name}</span>{" "}
        replaces {items} in{" "}
        <span className="font-mono text-xs wrap-anywhere text-foreground">{directory}</span>.
      </p>
    </ConfirmDialog>
  );
}

function CompressDialog({
  unit,
  directory,
  entry,
  onClose,
}: DialogProps & { readonly entry: Entry }) {
  const formId = useId();
  const compress = useCompressArchive(unit);
  const listing = useQuery(filesQuery(unit, directory));
  const [name, setName] = useState(entry.name);
  const [format, setFormat] = useState<ArchiveFormat>(".tar.gz");
  const [replacing, setReplacing] = useState(false);
  const trimmed = name.trim();
  const archive = `${trimmed}${format}`;
  const { problem, replaces } = archiveCheck(trimmed, archive, entry.name, listing.data);
  const ready = problem === null && (replaces === null || replacing);
  return (
    <Dialog
      open
      onClose={onClose}
      dismissible={!compress.isPending}
      title={<span className="wrap-anywhere">Compress {entry.name}</span>}
      description={
        entry.type === "directory"
          ? "Archives this folder and its contents beside the original."
          : "Creates an archive beside the original file."
      }
      footer={
        <>
          <Button variant="ghost" disabled={compress.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="default"
            type="submit"
            form={formId}
            disabled={!ready}
            loading={compress.isPending}
          >
            {submitLabel(replaces)}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready) return;
          compress.mutate(
            {
              source: joinPath(directory, entry.name),
              archive: joinPath(directory, archive),
              replace: replaces !== null && replacing,
            },
            {
              onSuccess: onClose,
              // A conflicting file appeared after the last listing; refresh so the replace option renders.
              onError: (error) => {
                if (alreadyExists(error)) void listing.refetch();
              },
            },
          );
        }}
      >
        <Field
          label="Archive name"
          error={problem}
          hint={<span className="font-mono wrap-anywhere">{joinPath(directory, archive)}</span>}
        >
          {(id, note) => (
            <div className="flex gap-1.5">
              <Input
                id={id}
                data-autofocus
                className="font-mono text-xs"
                value={name}
                aria-describedby={note}
                onChange={(event) => {
                  setName(event.target.value);
                  setReplacing(false);
                }}
              />
              <Select
                aria-label="Archive format"
                className="w-32 shrink-0 font-mono text-xs"
                value={format}
                options={Archives.SUFFIXES.map((option) => ({ value: option, label: option }))}
                onValueChange={(next) => {
                  setFormat(formatOf(next));
                  setReplacing(false);
                }}
              />
            </div>
          )}
        </Field>
        {replaces === null ? null : (
          <Checkbox
            label={replaceLabel(replaces, archive)}
            checked={replacing}
            onCheckedChange={(checked) => setReplacing(checked)}
          />
        )}
        <ProblemBanner error={compress.error} />
      </form>
    </Dialog>
  );
}

type PendingOf = { readonly [P in NonNullable<Pending> as P["kind"]]: P };

const DIALOGS: {
  readonly [K in keyof PendingOf]: (pending: PendingOf[K], props: DialogProps) => ReactNode;
} = {
  mkdir: (_pending, props) => <MkdirDialog {...props} />,
  touch: (_pending, props) => <TouchDialog {...props} />,
  rename: (pending, props) => <RenameDialog {...props} entry={pending.entry} />,
  delete: (pending, props) => <DeleteDialog {...props} entry={pending.entry} />,
  deleteMany: (pending, props) => <DeleteManyDialog {...props} entries={pending.entries} />,
  move: (pending, { unit, root, directory, onClose }) => (
    <MoveDialog
      unit={unit}
      root={root}
      directory={directory}
      entries={pending.entries}
      onClose={onClose}
    />
  ),
  compress: (pending, props) => <CompressDialog {...props} entry={pending.entry} />,
  extract: (pending, props) => (
    <ExtractDialog {...props} entry={pending.entry} entries={pending.entries} />
  ),
};

const dialogAs = <K extends keyof PendingOf>(kind: K, pending: PendingOf[K], props: DialogProps) =>
  DIALOGS[kind](pending, props);

export function Dialogs({ pending, ...props }: DialogProps & { readonly pending: Pending }) {
  return pending === null ? null : dialogAs(pending.kind, pending, props);
}
