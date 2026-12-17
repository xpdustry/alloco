import { useId, useRef, useState } from "react";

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
import type { CodeHandle } from "../ui/CodeMirrorEditor.tsx";
import { TEMPLATE_HINT } from "../ui/codeTemplates.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, FormLabel, Input } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { isShellScript } from "../ui/shellScript.ts";
import { VariablePicker } from "../variables/VariablePicker.tsx";
import { DiscardDialog } from "./DiscardDialog.tsx";

type ManagedFile = Schemas["ManagedFile"];

interface Draft {
  readonly target: string;
  readonly content: string;
  readonly executable: boolean;
}

const draftOf = ({ target, content, executable }: ManagedFile): Draft => ({
  target,
  content,
  executable,
});

function FileDialog({
  unit,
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
  readonly unit: string;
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
  const editor = useRef<CodeHandle>(null);
  const contents = useId();
  const [ready, setReady] = useState(false);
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
      description="Alloco overwrites the whole file before each start, so changes made on disk are lost. Backups leave it out unless its volume includes managed files."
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
        <div className="grid min-w-0 gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <FormLabel htmlFor={contents}>Contents</FormLabel>
            <VariablePicker ready={ready} unit={unit} editor={editor} contents={contents} />
          </div>
          <CodeArea
            ref={editor}
            onWindow={(window) => setReady(window !== null)}
            id={contents}
            describedBy={`${contents}-hint`}
            label="Contents"
            filename={draft.target}
            templated
            className="h-80 max-md:[&_.cm-editor]:text-base! max-md:[&_.cm-scroller]:leading-6!"
            text={draft.content}
            readOnly={false}
            onChange={(content) => setDraft({ ...draft, content })}
          />
          <p id={`${contents}-hint`} className="text-xs text-muted-foreground">
            {TEMPLATE_HINT}
            {isShellScript(draft.target, draft.content)
              ? " Shell scripts can also use $NAME without file management."
              : null}
          </p>
        </div>
        <Checkbox
          label="Executable"
          checked={draft.executable}
          onCheckedChange={(checked) => setDraft({ ...draft, executable: checked })}
        />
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
  });
  const [draft, setDraft] = useState(original);
  return (
    <FileDialog
      unit={unit}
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
      unit={unit}
      original={draftOf(edit.base)}
      title="Edit managed file"
      draft={edit.value}
      fixedTarget
      moved={edit}
      pending={update.isPending}
      error={update.error}
      onDraft={edit.set}
      onClose={onClose}
      onSave={({ content, executable }) =>
        update.mutate(
          { fileId: file.id, update: { content, executable, revision: edit.revision } },
          { onSuccess: onClose },
        )
      }
    />
  );
}

export function RemoveFile({
  unit,
  file,
  volume,
  onClose,
  onDeleted,
}: {
  readonly unit: string;
  readonly file: ManagedFile;
  /** `null` outside every volume, `undefined` when that is not known. */
  readonly volume: Schemas["Volume"] | null | undefined;
  readonly onDeleted: () => void;
  readonly onClose: () => void;
}) {
  const remove = useDeleteManagedFile(unit, onDeleted);
  const pinned = usePinned(file);
  return (
    <ConfirmDialog
      title="Stop managing this file?"
      confirmLabel="Stop managing"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate({ fileId: file.id, revision: pinned.revision })}
    >
      <p>
        Alloco will stop writing <span className="font-mono text-xs">{file.target}</span> and forget
        the contents saved here.
      </p>
      {volume === null ? null : (
        <p>
          {volume === undefined ? "In a volume, the" : "The"} last version written stays as an
          ordinary file, with its variables filled in. Secret values in it are replaced with{" "}
          <span className="font-mono text-xs">&lt;REDACTED_BY_ALLOCO&gt;</span>. New volume backups
          will include it.
        </p>
      )}
      {volume && isShellScript(file.target, file.content) ? (
        <p>
          To keep a value up to date, edit the script on disk to use <code>$NAME</code> instead of{" "}
          <code>{"{{NAME}}"}</code>.
        </p>
      ) : null}
      {volume ? null : (
        <p>
          {volume === undefined ? "Outside volumes, the" : "The"} file disappears from the server at
          the next start.
        </p>
      )}
    </ConfirmDialog>
  );
}
