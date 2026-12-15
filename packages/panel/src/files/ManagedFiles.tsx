import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import { same, useEdit, usePinned } from "../api/seen.ts";
import {
  useCreateManagedFile,
  useDeleteManagedFile,
  useUpdateManagedFile,
} from "../api/storage.ts";
import { Button } from "../ui/Button.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { CodeArea } from "../ui/CodeArea.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { DiscardDialog } from "./DiscardDialog.tsx";

type ManagedFile = Schemas["ManagedFile"];

interface Draft {
  readonly target: string;
  readonly content: string;
  readonly executable: boolean;
  readonly templated: boolean;
}

const draftOf = ({ target, content, executable, templated }: ManagedFile): Draft => ({
  target,
  content,
  executable,
  templated,
});

function FileDialog({
  title,
  draft,
  original,
  fixedTarget,
  moved,
  pending,
  error,
  onDraft,
  onSave,
  onClose,
}: {
  readonly title: string;
  readonly draft: Draft;
  readonly original: Draft;
  readonly fixedTarget: boolean;
  readonly moved: { readonly moved: boolean; readonly restart: () => void } | null;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onDraft: (draft: Draft) => void;
  readonly onSave: (draft: Draft) => void;
  readonly onClose: () => void;
}) {
  const [discarding, setDiscarding] = useState(false);
  const close = () => {
    if (pending) return;
    if (same(draft, original)) onClose();
    else setDiscarding(true);
  };
  const setDraft = onDraft;
  const valid = draft.target.startsWith("/") && draft.target.length > 1;
  return (
    <Dialog
      open
      side="wide"
      dismissible={!pending}
      onClose={close}
      title={title}
      footer={
        <>
          <Button variant="ghost" disabled={pending} onClick={close}>
            Cancel
          </Button>
          <Button
            variant="default"
            disabled={!valid || moved?.moved === true}
            loading={pending}
            onClick={() => onSave(draft)}
          >
            Save
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {moved === null ? null : <ChangedSince moved={moved.moved} onRestart={moved.restart} />}
        <Field label="File path">
          {(id) => (
            <Input
              id={id}
              className="font-mono"
              placeholder="/data/server.properties"
              value={draft.target}
              disabled={fixedTarget}
              onChange={(event) => setDraft({ ...draft, target: event.target.value })}
            />
          )}
        </Field>
        <Field label="Contents" hint="Templated files use {{NAME}} for server variables.">
          {(id, hint) => (
            <CodeArea
              id={id}
              describedBy={hint}
              label="Contents"
              filename={draft.target}
              templated={draft.templated}
              className="h-80 max-md:[&_.cm-editor]:text-base! max-md:[&_.cm-scroller]:leading-6!"
              text={draft.content}
              readOnly={false}
              onChange={(content) => setDraft({ ...draft, content })}
            />
          )}
        </Field>
        <div className="flex flex-wrap gap-4">
          <Checkbox
            label="Executable"
            checked={draft.executable}
            onCheckedChange={(checked) => setDraft({ ...draft, executable: checked })}
          />
          <Checkbox
            label="Templated"
            checked={draft.templated}
            onCheckedChange={(checked) => setDraft({ ...draft, templated: checked })}
          />
        </div>
        <ProblemBanner error={error} />
        {discarding ? (
          <DiscardDialog
            path={draft.target}
            onKeep={() => setDiscarding(false)}
            onDiscard={onClose}
          />
        ) : null}
      </div>
    </Dialog>
  );
}

export function AddFile({
  unit,
  folder,
  onClose,
}: {
  readonly unit: string;
  readonly folder: string | null;
  readonly onClose: () => void;
}) {
  const create = useCreateManagedFile(unit);
  const [original] = useState<Draft>({
    target: folder === null ? "" : `${folder.replace(/\/$/u, "")}/`,
    content: "",
    executable: false,
    templated: false,
  });
  const [draft, setDraft] = useState(original);
  return (
    <FileDialog
      original={original}
      title="New managed file"
      draft={draft}
      fixedTarget={false}
      moved={null}
      onDraft={setDraft}
      pending={create.isPending}
      error={create.error}
      onClose={onClose}
      onSave={(draft) => create.mutate(draft, { onSuccess: onClose })}
    />
  );
}

export function EditFile({
  unit,
  file,
  onClose,
}: {
  readonly unit: string;
  readonly file: ManagedFile;
  readonly onClose: () => void;
}) {
  const update = useUpdateManagedFile(unit);
  const edit = useEdit(file, draftOf);
  return (
    <FileDialog
      original={draftOf(edit.base)}
      title="Edit managed file"
      draft={edit.value}
      fixedTarget
      moved={edit}
      pending={update.isPending}
      error={update.error}
      onDraft={edit.set}
      onClose={onClose}
      onSave={({ content, executable, templated }) =>
        update.mutate(
          { fileId: file.id, update: { content, executable, templated, revision: edit.revision } },
          { onSuccess: onClose },
        )
      }
    />
  );
}

export function RemoveFile({
  unit,
  file,
  onClose,
  onDeleted,
}: {
  readonly unit: string;
  readonly file: ManagedFile;
  readonly onDeleted: () => void;
  readonly onClose: () => void;
}) {
  const remove = useDeleteManagedFile(unit, onDeleted);
  const pinned = usePinned(file);
  return (
    <ConfirmDialog
      title="Delete managed file?"
      confirmLabel="Delete file"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate({ fileId: file.id, revision: pinned.revision })}
    >
      <p>
        <span className="font-mono text-xs">{file.target}</span> will no longer be managed by
        Alloco. In a volume, plain files stay as they are; files rendered with secrets are
        overwritten with <span className="font-mono text-xs">&lt;REDACTED_BY_ALLOCO&gt;</span>.
        Outside volumes, the managed file is removed on the next start.
      </p>
    </ConfirmDialog>
  );
}
