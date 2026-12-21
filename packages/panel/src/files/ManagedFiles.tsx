import { useId, useRef, useState } from "react";

import type { Schemas } from "../api/client.ts";
import { same, useEdit, usePinned } from "../api/seen.ts";
import {
  useCreateManagedFile,
  useDeleteManagedFile,
  usePreviewManagedFile,
  useUpdateManagedFile,
} from "../api/storage.ts";
import { useLeaveGuard } from "../navigation/router.ts";
import { Button } from "../ui/Button.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { CodeArea } from "../ui/CodeArea.tsx";
import type { CodeHandle } from "../ui/CodeMirrorEditor.tsx";
import { TEMPLATE_HINT } from "../ui/codeTemplates.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Checkbox, Field, FormLabel, Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { isShellScript } from "../ui/shellScript.ts";
import { VariablePicker } from "../variables/VariablePicker.tsx";
import { DiscardDialog } from "./DiscardDialog.tsx";

type ManagedFile = Schemas["ManagedFile"];

const EDITOR_STYLE = "h-80 phone:[&_.cm-editor]:text-base! phone:[&_.cm-scroller]:leading-6!";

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

function FileContents({
  unit,
  draft,
  setDraft,
}: {
  readonly unit: string;
  readonly draft: Draft;
  readonly setDraft: (draft: Draft) => void;
}) {
  const editor = useRef<CodeHandle>(null);
  const contents = useId();
  const preview = usePreviewManagedFile(unit);
  const current = preview.variables === draft.content;
  const output = current ? preview.data : undefined;
  const showing = output !== undefined;
  const [ready, setReady] = useState(false);
  return (
    <div className="grid min-w-0 gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <FormLabel htmlFor={showing ? contents + "-preview" : contents}>
          {showing ? "Preview" : "Contents"}
        </FormLabel>
        <div className="flex items-center gap-1">
          {showing ? null : (
            <VariablePicker ready={ready} unit={unit} editor={editor} contents={contents} />
          )}
          <Button
            size="sm"
            className="text-xs"
            loading={preview.isPending}
            onClick={() => (showing ? preview.reset() : preview.mutate(draft.content))}
          >
            <Icon name={showing ? "edit" : "eye"} />
            {showing ? "Edit" : "Preview"}
          </Button>
        </div>
      </div>
      {/* Keep the draft mounted so previewing preserves selection and undo history. */}
      <div hidden={showing} className="min-w-0">
        <CodeArea
          ref={editor}
          onWindow={(window) => setReady(window !== null)}
          id={contents}
          describedBy={`${contents}-hint`}
          label="Contents"
          filename={draft.target}
          templated
          className={EDITOR_STYLE}
          text={draft.content}
          readOnly={false}
          onChange={(content) => {
            if (!preview.isIdle) preview.reset();
            setDraft({ ...draft, content });
          }}
        />
      </div>
      {showing ? (
        <CodeArea
          id={contents + "-preview"}
          describedBy={`${contents}-hint`}
          label="Preview"
          filename={draft.target}
          className={EDITOR_STYLE}
          text={output.content}
          readOnly
          onChange={() => undefined}
        />
      ) : null}
      <p role="status" id={`${contents}-hint`} className="text-xs text-muted-foreground">
        {showing ? (
          <>
            Values can change before startup.{" "}
            {output.containsSecret ? "Secrets are hidden. " : null}Save keeps the template.
          </>
        ) : (
          <>
            {TEMPLATE_HINT}
            {isShellScript(draft.target, draft.content)
              ? " Shell scripts can also use $NAME without file management."
              : null}
          </>
        )}
      </p>
      <ProblemBanner error={current ? preview.error : null} />
    </div>
  );
}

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
  const [discarding, setDiscarding] = useState(false);
  const leave = useLeaveGuard(!same(draft, original));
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
          <DialogCancel disabled={pending} onClick={close} />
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
        <FileContents unit={unit} draft={draft} setDraft={setDraft} />
        <Checkbox
          label="Executable"
          checked={draft.executable}
          onCheckedChange={(checked) => setDraft({ ...draft, executable: checked })}
        />
        <ProblemBanner error={error} />
        {discarding || leave.asking ? (
          <DiscardDialog
            path={draft.target}
            onKeep={() => {
              setDiscarding(false);
              leave.keep();
            }}
            onDiscard={() => {
              leave.discard();
              onClose();
            }}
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
          {
            fileId: file.id,
            update: {
              ...(content === edit.base.content ? {} : { content }),
              ...(executable === edit.base.executable ? {} : { executable }),
              revision: edit.revision,
            },
          },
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
