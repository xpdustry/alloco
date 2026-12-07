import { Bytes } from "@alloco/contract/pure";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { meQuery } from "../api/auth.ts";
import { useCapability, type Capability } from "../api/capabilities.ts";
import { usePower } from "../api/catalog.ts";
import { isApprovalPending } from "../api/client.ts";
import {
  alreadyExists,
  encodeFile,
  fileContentQuery,
  useWriteFile,
  type FileRead,
  type SaveBase,
  type TextFile,
  unreadable,
} from "../api/files.ts";
import { useKeptDraft } from "../api/kept.ts";
import { keys } from "../api/keys.ts";
import { isNotFound, isStale, ProblemError } from "../api/problem.ts";
import { guarded, useLeaveGuard } from "../navigation/router.ts";
import { Button } from "../ui/Button.tsx";
import { CodeArea, isSaveShortcut } from "../ui/CodeArea.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { copy } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { holdPower, usePowerLock } from "../units/PowerControls.tsx";
import { SaveAsDialog } from "./BrowserDialogs.tsx";
import { downloadAs, nameOf } from "./download.ts";
import { TextDiff } from "./TextDiff.tsx";
import { parentOf } from "./workspace.ts";

const EDITABLE_BYTES = 2 * Bytes.MiB;

function DiscardDialog({
  path,
  onKeep,
  onDiscard,
}: {
  readonly path: string;
  readonly onKeep: () => void;
  readonly onDiscard: () => void;
}) {
  return (
    <ConfirmDialog
      title="Discard unsaved changes?"
      confirmLabel="Discard changes"
      cancelLabel="Keep editing"
      pending={false}
      onConfirm={onDiscard}
      onClose={onKeep}
    >
      <p>
        Your changes to <span className="font-mono text-foreground">{path}</span> have not been
        saved.
      </p>
    </ConfirmDialog>
  );
}

export interface Snapshot {
  readonly file: TextFile;
  readonly version: string;
}

export interface EditorDraft {
  readonly base: Snapshot;
  readonly text: string;
}

export const editorView = (latest: Snapshot, draft: EditorDraft | null) => {
  const changedOnDisk = draft !== null && draft.base.version !== latest.version;
  const text = draft?.text ?? latest.file.text;
  const dirty = draft !== null && (draft.text !== latest.file.text || changedOnDisk);
  return { text, changedOnDisk, dirty, encoding: draft?.base.file ?? latest.file };
};

export const editDraft = (
  latest: Snapshot,
  draft: EditorDraft | null,
  next: string,
): EditorDraft | null => {
  const base = draft?.base ?? latest;
  return next === latest.file.text && base.version === latest.version ? null : { base, text: next };
};

/** Clears the draft when nothing was typed during the save; otherwise rebases newer edits against the saved version. */
export const savedDraft = (current: EditorDraft | null, saved: Snapshot): EditorDraft | null =>
  current === null || current.text === saved.file.text ? null : { base: saved, text: current.text };

export interface NonTextVersion {
  readonly version: string;
}

/** Sends the last-read version as the save base so unread remote changes fail with 409 instead of overwriting. */
export const saveBaseOf = (
  latest: Snapshot,
  gone: boolean,
  unshown: NonTextVersion | null,
): SaveBase =>
  gone
    ? { createOnly: true }
    : unshown === null
      ? { version: latest.version }
      : { version: unshown.version };

export const keptOf = (read: FileRead, draft: EditorDraft | null) => {
  if (read.content.kind === "text") {
    return { latest: { file: read.content, version: read.version }, unshown: null };
  }
  return draft === null ? null : { latest: draft.base, unshown: { version: read.version } };
};

function Notice({
  children,
  actions,
}: {
  readonly children: ReactNode;
  readonly actions: ReactNode;
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
    >
      <span className="min-w-0 flex-1 basis-60">{children}</span>
      <div className="flex flex-wrap gap-1">{actions}</div>
    </div>
  );
}

function ChangedBanner({
  onCompare,
  onSaveAs,
  onReload,
}: {
  readonly onCompare: () => void;
  readonly onSaveAs: () => void;
  readonly onReload: () => void;
}) {
  return (
    <Notice
      actions={
        <>
          <Button size="sm" variant="ghost" onClick={onCompare}>
            Compare
          </Button>
          <Button size="sm" variant="ghost" onClick={onSaveAs}>
            Save as…
          </Button>
          <Button size="sm" variant="ghost" onClick={onReload}>
            Reload from disk
          </Button>
        </>
      }
    >
      This file changed on disk. Compare before overwriting. Reload discards your edits.
    </Notice>
  );
}

function UnshownBanner({
  onCopy,
  onSaveAs,
  onDownload,
}: {
  readonly onCopy: () => void;
  readonly onSaveAs: () => void;
  readonly onDownload: () => void;
}) {
  return (
    <Notice
      actions={
        <>
          <Button size="sm" variant="ghost" onClick={onCopy}>
            Copy text
          </Button>
          <Button size="sm" variant="ghost" onClick={onSaveAs}>
            Save as…
          </Button>
          <Button size="sm" variant="ghost" onClick={onDownload}>
            Download
          </Button>
        </>
      }
    >
      This file changed on disk. Save your edits as a new file or copy the text.
    </Notice>
  );
}

function GoneBanner({ dirty, onClose }: { readonly dirty: boolean; readonly onClose: () => void }) {
  return (
    <Notice
      actions={
        <Button size="sm" variant="ghost" onClick={onClose}>
          Close file
        </Button>
      }
    >
      This file was deleted or moved.
      {dirty ? " Save as a new file to restore it at this path." : null}
    </Notice>
  );
}

function CompareDialog({
  path,
  disk,
  mine,
  onClose,
}: {
  readonly path: string;
  readonly disk: string;
  readonly mine: string;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open
      side="wide"
      onClose={onClose}
      title="Compare with disk"
      description={
        <>
          <span className="font-mono">{path}</span>: <span className="text-destructive">-</span> on
          disk now, <span className="text-success">+</span> your text.
        </>
      }
      footer={<Button onClick={onClose}>Back to editing</Button>}
    >
      <TextDiff before={disk} after={mine} />
    </Dialog>
  );
}

export type SaveAction = "save" | "saveAndRestart";

export const savingOf = (action: SaveAction | null) => ({
  busy: action !== null,
  save: action === "save",
  saveAndRestart: action === "saveAndRestart",
});

type SaveMode = "save" | "overwrite" | "recreate";

const SAVE_LABELS: Readonly<Record<SaveMode, string>> = {
  save: "Save",
  overwrite: "Overwrite",
  recreate: "Save as new file",
};

const RESTART_LABELS: Readonly<Record<SaveMode, string>> = {
  save: "Save and restart",
  overwrite: "Overwrite and restart",
  recreate: "Save as new and restart",
};

function EditorActions({
  dirty,
  mode,
  canWrite,
  canRestart,
  action,
  powerLocked,
  onSave,
  onSaveAndRestart,
}: {
  readonly dirty: boolean;
  readonly mode: SaveMode;
  readonly canWrite: Capability;
  readonly canRestart: Capability;
  readonly action: SaveAction | null;
  readonly powerLocked: boolean;
  readonly onSave: () => void;
  readonly onSaveAndRestart: () => void;
}) {
  const saving = savingOf(action);
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {dirty ? (
        <span className="mr-auto text-xs text-warning-foreground">Unsaved changes</span>
      ) : null}
      <GatedButton
        gate={canRestart}
        size="sm"
        disabled={!dirty || saving.busy || powerLocked}
        loading={saving.saveAndRestart}
        onClick={onSaveAndRestart}
      >
        <Icon name="restart" />
        {RESTART_LABELS[mode]}
      </GatedButton>
      <GatedButton
        gate={canWrite}
        size="sm"
        variant="default"
        disabled={!dirty || saving.busy}
        loading={saving.save}
        onClick={onSave}
      >
        {SAVE_LABELS[mode]}
      </GatedButton>
    </div>
  );
}

/** Only a version mismatch is another editor's change; other 409s, such as a full volume, are errors to show. */
export const isSaveConflict = (error: unknown) => isStale(error) || alreadyExists(error);

const isDiskFull = (error: unknown) =>
  error instanceof ProblemError && error.code === "disk_limit_exceeded";

const useSave = ({
  unit,
  path,
  latest,
  gone,
  unshown,
  view,
  setDraft,
}: {
  readonly unit: string;
  readonly path: string;
  readonly latest: Snapshot;
  readonly gone: boolean;
  readonly unshown: NonTextVersion | null;
  readonly view: ReturnType<typeof editorView>;
  readonly setDraft: (update: (current: EditorDraft | null) => EditorDraft | null) => void;
}) => {
  const [action, setAction] = useState<SaveAction | null>(null);
  const client = useQueryClient();
  const write = useWriteFile(unit);
  const restart = usePower(unit, "restart");
  const store = async () => {
    const saved: TextFile = { ...view.encoding, text: view.text };
    const content = encodeFile(saved, saved.text);
    const result = await write
      .mutateAsync({ path, content, base: saveBaseOf(latest, gone, unshown) })
      .catch(async (error: unknown) => {
        if (isSaveConflict(error)) {
          await client.invalidateQueries({ queryKey: keys.fileContent(unit, path) });
        }
        throw error;
      });
    if (result === undefined || isApprovalPending(result)) return false;
    // Preserve text typed during the in-flight write as edits against the newly saved version.
    setDraft((current) => savedDraft(current, { file: saved, version: result.version }));
    return true;
  };
  const save = (next: SaveAction) => {
    if (action !== null || !view.dirty) return;
    const running =
      next === "save"
        ? store()
        : holdPower(unit, "restart", async () => {
            if (await store()) await restart.mutateAsync();
          });
    if (running === undefined) return;
    setAction(next);
    void running.catch(() => undefined).finally(() => setAction(null));
  };
  return { action, save, error: isSaveConflict(write.error) ? null : write.error };
};

function Notices({
  gone,
  unshown,
  changed,
  dirty,
  recheck,
  onClose,
  onCompare,
  onCopy,
  onSaveAs,
  onDownload,
  onReload,
}: {
  readonly gone: boolean;
  readonly unshown: boolean;
  readonly changed: boolean;
  readonly dirty: boolean;
  readonly recheck: { readonly error: unknown; readonly retry: () => void } | null;
  readonly onClose: () => void;
  readonly onCompare: () => void;
  readonly onCopy: () => void;
  readonly onSaveAs: () => void;
  readonly onDownload: () => void;
  readonly onReload: () => void;
}) {
  if (gone) return <GoneBanner dirty={dirty} onClose={onClose} />;
  return (
    <>
      {unshown ? (
        <UnshownBanner onCopy={onCopy} onSaveAs={onSaveAs} onDownload={onDownload} />
      ) : changed ? (
        <ChangedBanner onCompare={onCompare} onSaveAs={onSaveAs} onReload={onReload} />
      ) : null}
      {recheck === null ? null : <ProblemBanner error={recheck.error} onRetry={recheck.retry} />}
    </>
  );
}

const editorStateOf = (
  latest: Snapshot,
  read: NonTextVersion | null,
  draft: EditorDraft | null,
  recheck: { readonly error: unknown } | null,
) => {
  const gone = recheck !== null && isNotFound(recheck.error);
  const unshown = read ?? (recheck !== null && unreadable(recheck.error) ? { version: "*" } : null);
  // Keep the last read visible when deleted (saving only if modified); for non-text disk content, any draft is the only editable copy.
  const shown = editorView(latest, draft);
  const view = { ...shown, dirty: shown.dirty || (read !== null && draft !== null) };
  const changed = view.changedOnDisk || unshown !== null;
  const mode: SaveMode = gone ? "recreate" : changed ? "overwrite" : "save";
  return { gone, unshown, view, mode };
};

function EditorDialogs({
  unit,
  path,
  disk,
  view,
  comparing,
  savingAs,
  leave,
  onCompared,
  onSavedAs,
  onOpen,
}: {
  readonly unit: string;
  readonly path: string;
  readonly disk: string;
  readonly view: ReturnType<typeof editorView>;
  readonly comparing: boolean;
  readonly savingAs: boolean;
  readonly leave: ReturnType<typeof useLeaveGuard>;
  readonly onCompared: () => void;
  readonly onSavedAs: () => void;
  readonly onOpen: (path: string, size: number) => void;
}) {
  return (
    <>
      {comparing ? (
        <CompareDialog path={path} disk={disk} mine={view.text} onClose={onCompared} />
      ) : null}
      {savingAs ? (
        <SaveAsDialog
          unit={unit}
          directory={parentOf(path)}
          content={encodeFile(view.encoding, view.text)}
          onClose={onSavedAs}
          onSaved={(saved, size) => {
            leave.release();
            onOpen(saved, size);
          }}
        />
      ) : null}
      {leave.asking ? (
        <DiscardDialog path={path} onKeep={leave.keep} onDiscard={leave.discard} />
      ) : null}
    </>
  );
}

function Editor({
  unit,
  path,
  latest,
  unshown: read,
  draft,
  recheck,
  onDraft,
  onClose,
  onOpen,
}: {
  readonly unit: string;
  readonly path: string;
  readonly latest: Snapshot;
  readonly unshown: NonTextVersion | null;
  readonly draft: EditorDraft | null;
  readonly recheck: { readonly error: unknown; readonly retry: () => void } | null;
  readonly onDraft: (update: (current: EditorDraft | null) => EditorDraft | null) => void;
  readonly onClose: () => void;
  readonly onOpen: (path: string, size: number) => void;
}) {
  const [comparing, setComparing] = useState(false);
  const [savingAs, setSavingAs] = useState(false);
  const power = usePowerLock(unit);
  const canWrite = useCapability({ action: "files.write", targets: { unit } });
  const canRestart = useCapability({ action: "files.saveAndRestart", targets: { unit } });
  const { gone, unshown, view, mode } = editorStateOf(latest, read, draft, recheck);
  const leave = useLeaveGuard(view.dirty);
  const setDraft = onDraft;
  const { action, save, error } = useSave({ unit, path, latest, gone, unshown, view, setDraft });
  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-2 p-3"
      onKeyDown={(event) => {
        if (!isSaveShortcut(event)) return;
        event.preventDefault();
        // Require an explicit button click (never Ctrl+S) to overwrite a remote conflict.
        if (canWrite.allowed && mode === "save") save("save");
      }}
    >
      <Notices
        gone={gone}
        unshown={read !== null}
        changed={view.changedOnDisk}
        dirty={view.dirty}
        recheck={recheck}
        onClose={() => guarded(onClose)}
        onCompare={() => setComparing(true)}
        onCopy={() => void copy(view.text, "Text", () => undefined)}
        onSaveAs={() => setSavingAs(true)}
        onDownload={() => void downloadAs(unit, path, nameOf(path))}
        onReload={() => setDraft(() => null)}
      />
      <CodeArea
        label={`Contents of ${path}`}
        filename={path}
        className="md:h-auto md:flex-1 md:resize-none"
        text={view.text}
        readOnly={!canWrite.allowed}
        onChange={(next) =>
          setDraft((current) =>
            read === null ? editDraft(latest, current, next) : { base: latest, text: next },
          )
        }
      />
      {isDiskFull(error) ? (
        <ProblemBanner
          error={error}
          title="Not saved: the volume is full"
          hint="Your changes are still here. Free up space on the volume or raise its disk limit, then save again."
        />
      ) : (
        <ProblemBanner error={error} />
      )}
      <EditorActions
        dirty={view.dirty}
        mode={mode}
        canWrite={canWrite}
        canRestart={canRestart}
        action={action}
        powerLocked={power !== undefined && action !== "saveAndRestart"}
        onSave={() => save("save")}
        onSaveAndRestart={() => save("saveAndRestart")}
      />
      <EditorDialogs
        unit={unit}
        path={path}
        disk={latest.file.text}
        view={view}
        comparing={comparing}
        savingAs={savingAs}
        leave={leave}
        onCompared={() => setComparing(false)}
        onSavedAs={() => setSavingAs(false)}
        onOpen={onOpen}
      />
    </div>
  );
}

function DownloadInstead({
  unit,
  path,
  title,
  reason,
}: {
  readonly unit: string;
  readonly path: string;
  readonly title: string;
  readonly reason: string;
}) {
  return (
    <EmptyState
      icon="file"
      title={title}
      action={
        <Button size="sm" onClick={() => void downloadAs(unit, path, nameOf(path))}>
          <Icon name="download" />
          Download
        </Button>
      }
    >
      {reason} Download the file to open it locally.
    </EmptyState>
  );
}

export function FileEditor({
  unit,
  path,
  size,
  actions,
  back,
  onClose,
  onOpen,
}: {
  readonly unit: string;
  readonly path: string;
  readonly size: number;
  readonly actions?: ReactNode;
  readonly back?: ReactNode;
  readonly onClose: () => void;
  readonly onOpen: (path: string, size: number) => void;
}) {
  const editable = size <= EDITABLE_BYTES;
  const content = useQuery({ ...fileContentQuery(unit, path), enabled: editable });
  // Store the draft above the editor so a non-text read cannot discard it, and persist it in sessionStorage across 401 re-logins.
  const person = useQuery(meQuery).data?.person.id;
  const [draft, setDraft] = useKeptDraft(person, unit, path);
  const loaded = content.data;
  const kept = loaded === undefined ? null : keptOf(loaded, draft);
  return (
    <section aria-label={path} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-12 shrink-0 items-center gap-2 border-b pr-2 pl-3">
        {back}
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{path}</span>
        <span className="text-xs text-muted-foreground tabular-nums">{Bytes.format(size)}</span>
        {actions}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Close file"
          onClick={() => guarded(onClose)}
        >
          <Icon name="close" />
        </Button>
      </div>
      {!editable ? (
        <DownloadInstead
          unit={unit}
          path={path}
          title="Too large to edit in browser"
          reason={`The editor supports files up to ${Bytes.format(EDITABLE_BYTES)}.`}
        />
      ) : loaded === undefined ? (
        <Loaded query={content} className="m-3">
          {() => null}
        </Loaded>
      ) : kept === null ? (
        <DownloadInstead
          unit={unit}
          path={path}
          title="Cannot edit in browser"
          reason={loaded.content.kind === "opaque" ? loaded.content.reason : ""}
        />
      ) : (
        <Editor
          unit={unit}
          path={path}
          latest={kept.latest}
          unshown={kept.unshown}
          draft={draft}
          recheck={
            content.isError ? { error: content.error, retry: () => void content.refetch() } : null
          }
          onDraft={setDraft}
          onClose={onClose}
          onOpen={onOpen}
        />
      )}
    </section>
  );
}
