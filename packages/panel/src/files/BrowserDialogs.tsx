import { Archives } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";

import { isApprovalPending, type Schemas } from "../api/client.ts";
import {
  filesQuery,
  useCompressArchive,
  useExtractArchive,
  blockedByModes,
  useDeleteFile,
  useMakeDirectory,
  useRenameFile,
  useWriteFile,
  alreadyExists,
} from "../api/files.ts";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input, Select } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import {
  archiveCheck,
  formatOf,
  replaceLabel,
  submitLabel,
  type ArchiveFormat,
} from "./archive.ts";
import { newNameProblem } from "./listing.ts";
import { joinPath } from "./tree.ts";

type Entry = Schemas["FileEntry"];

export type Pending =
  | { readonly kind: "rename" | "delete" | "compress"; readonly entry: Entry }
  | { readonly kind: "extract"; readonly entry: Entry; readonly entries: number }
  | { readonly kind: "mkdir" | "touch" }
  | null;

interface DialogProps {
  readonly unit: string;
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
}: Omit<DialogProps, "onCreated"> & {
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
              autoFocus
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
            onSuccess: (result) => {
              onClose();
              if (!isApprovalPending(result)) onCreated(path);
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
            onSuccess: (result) => {
              onClose();
              if (!isApprovalPending(result)) onSaved(path, content.byteLength);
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
                autoFocus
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
