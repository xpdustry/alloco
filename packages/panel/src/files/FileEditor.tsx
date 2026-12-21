import { Bytes, Media } from "@alloco/contract/pure";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { meQuery } from "../api/auth.ts";
import { useCapability, type Capability } from "../api/capabilities.ts";
import { usePower } from "../api/catalog.ts";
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
import { useShell } from "../navigation/shell.ts";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { isSaveShortcut } from "../ui/CodeArea.tsx";
import type { EditSteps } from "../ui/CodeMirrorEditor.tsx";
import { copy } from "../ui/CopyValue.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import type { MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { holdPower, usePowerLock } from "../units/PowerControls.tsx";
import { SaveAsDialog } from "./BrowserDialogs.tsx";
import { DiscardDialog } from "./DiscardDialog.tsx";
import { downloadAs, nameOf } from "./download.ts";
import { EditorActions, type SaveAction, type SaveMode } from "./EditorActions.tsx";
import { FileCode } from "./FileCode.tsx";
import { FileMenu, useCodeView, type CodeView, type Pin } from "./FileMenu.tsx";
import { FileHeader } from "./FilePath.tsx";
import { LargeFileViewer } from "./LargeFileViewer.tsx";
import { DownloadState, MediaPreview } from "./MediaPreview.tsx";
import { TextDiff } from "./TextDiff.tsx";
import { parentOf } from "./workspace.ts";

/** Saving sends the whole text, which the node takes up to this size. */
const EDITABLE_BYTES = Bytes.WHOLE_FILE_MAX;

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

/** Text taken back while a save is on its way stays a draft: what is saved will differ from it. */
export const editDraft = (
  latest: Snapshot,
  draft: EditorDraft | null,
  next: string,
  saving = false,
): EditorDraft | null => {
  const base = draft?.base ?? latest;
  const unchanged = next === latest.file.text && base.version === latest.version;
  return unchanged && !saving ? null : { base, text: next };
};

/** Once a save is over, a draft that says what its base says has nothing to keep. */
export const settledDraft = (draft: EditorDraft | null): EditorDraft | null =>
  draft?.text === draft?.base.file.text ? null : draft;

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

/**
 * A file that grew past the editor since its draft was made: the draft is the only copy left to
 * recover. Its version unread, as for any file no longer text, saving over it is an explicit
 * overwrite.
 */
const strandedOf = (draft: EditorDraft | null) =>
  draft === null ? null : { latest: draft.base, unshown: { version: "*" } };

/**
 * What the editor opens on: the file read as text, a draft over it, or nothing yet. A file the
 * node refuses to read whole (it grew past the limit since it was listed), or no longer has,
 * strands its draft too.
 */
const shownOf = (
  editable: boolean,
  loaded: FileRead | undefined,
  draft: EditorDraft | null,
  error: unknown,
) => {
  if (!editable || (loaded === undefined && (unreadable(error) || isNotFound(error))))
    return strandedOf(draft);
  return loaded === undefined ? null : keptOf(loaded, draft);
};

/**
 * The file's size as the last save here left it, or a read last found it: the size it was opened
 * at is stale from then.
 */
const useSavedSize = (path: string, size: number) => {
  const [saved, setSaved] = useState<{ readonly path: string; readonly bytes: number } | null>(
    null,
  );
  const bytes = saved?.path === path ? saved.bytes : size;
  return [bytes, (stored: number) => setSaved({ path, bytes: stored })] as const;
};

function Notice({
  children,
  actions,
}: {
  readonly children: ReactNode;
  readonly actions: ReactNode;
}) {
  return (
    <Callout inline tone="warning" className="m-2" actions={actions}>
      {children}
    </Callout>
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
            Reload<span className="phone:@max-sm:sr-only"> from disk</span>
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
  onSaved,
  action,
  setAction,
}: {
  readonly unit: string;
  readonly path: string;
  readonly latest: Snapshot;
  readonly gone: boolean;
  readonly unshown: NonTextVersion | null;
  readonly view: ReturnType<typeof editorView>;
  readonly setDraft: (update: (current: EditorDraft | null) => EditorDraft | null) => void;
  readonly onSaved: (bytes: number) => void;
  readonly action: SaveAction | null;
  readonly setAction: (action: SaveAction | null) => void;
}) => {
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
    if (result === undefined) return false;
    onSaved(content.byteLength);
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
    void running
      .catch(() => undefined)
      .finally(() => {
        setAction(null);
        // An unread version leaves the draft as the only copy, changed or not.
        if (unshown === null) setDraft(settledDraft);
      });
  };
  return {
    save,
    reset: write.reset,
    error: isSaveConflict(write.error) ? null : write.error,
  };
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
  saving: boolean,
) => {
  const gone = recheck !== null && isNotFound(recheck.error);
  const unshown = read ?? (recheck !== null && unreadable(recheck.error) ? { version: "*" } : null);
  // Keep the last read visible when deleted (saving only if modified); for non-text disk content, any draft is the only editable copy.
  const shown = editorView(latest, draft);
  const view = { ...shown, dirty: shown.dirty || ((saving || read !== null) && draft !== null) };
  const changed = view.changedOnDisk || unshown !== null;
  const mode: SaveMode = gone ? "recreate" : changed ? "overwrite" : "save";
  return { gone, unshown, view, mode };
};

/** What the file's menu or its foot asked for, open over the editor. */
type Asking = "compare" | "saveAs" | "discard" | null;

function EditorDialogs({
  unit,
  path,
  disk,
  view,
  comparing,
  savingAs,
  discarding,
  leave,
  clearDraft,
  onCompared,
  onSavedAs,
  onKeepDiscard,
  onConfirmDiscard,
  onOpen,
}: {
  readonly unit: string;
  readonly path: string;
  readonly disk: string;
  readonly view: ReturnType<typeof editorView>;
  readonly comparing: boolean;
  readonly savingAs: boolean;
  readonly discarding: boolean;
  readonly leave: ReturnType<typeof useLeaveGuard>;
  readonly clearDraft: () => void;
  readonly onCompared: () => void;
  readonly onSavedAs: () => void;
  readonly onKeepDiscard: () => void;
  readonly onConfirmDiscard: () => void;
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
            clearDraft();
            leave.release();
            onOpen(saved, size);
          }}
        />
      ) : null}
      {leave.asking ? (
        <DiscardDialog
          path={path}
          onKeep={leave.keep}
          onDiscard={() => {
            clearDraft();
            leave.discard();
          }}
        />
      ) : discarding ? (
        <DiscardDialog path={path} onKeep={onKeepDiscard} onDiscard={onConfirmDiscard} />
      ) : null}
    </>
  );
}

const onSaveShortcut = (save: () => void) => (event: KeyboardEvent<HTMLElement>) => {
  if (!isSaveShortcut(event)) return;
  // Ignore Ctrl+S bubbling from portalled dialogs (Save as, Discard, Compare).
  if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
  event.preventDefault();
  save();
};

function Editor({
  unit,
  path,
  latest,
  unshown: read,
  state,
  recheck,
  code,
  asking,
  onAsk,
  action,
  setAction,
  onDraft,
  clearDraft,
  onSaved,
  onClose,
  onOpen,
}: {
  readonly unit: string;
  readonly path: string;
  readonly latest: Snapshot;
  readonly unshown: NonTextVersion | null;
  readonly state: ReturnType<typeof editorStateOf>;
  readonly recheck: { readonly error: unknown; readonly retry: () => void } | null;
  readonly code: CodeView;
  readonly asking: Asking;
  readonly onAsk: (asking: Asking) => void;
  readonly action: SaveAction | null;
  readonly setAction: (action: SaveAction | null) => void;
  readonly clearDraft: () => void;
  readonly onDraft: (update: (current: EditorDraft | null) => EditorDraft | null) => void;
  readonly onSaved: (bytes: number) => void;
  readonly onClose: () => void;
  readonly onOpen: (path: string, size: number) => void;
}) {
  const canWrite = useCapability({ action: "files.write", targets: { unit } });
  const [steps, setSteps] = useState<EditSteps>({ undo: false, redo: false });
  const power = usePowerLock(unit);
  const canRestart = useCapability({ action: "files.saveAndRestart", targets: { unit } });
  const { gone, unshown, view, mode } = state;
  const leave = useLeaveGuard(view.dirty);
  const setDraft = onDraft;
  // At once: a Back right behind the key must find the leave guard standing.
  const changeText = (next: string) =>
    flushSync(() =>
      setDraft((current) =>
        read === null
          ? editDraft(latest, current, next, action !== null)
          : { base: latest, text: next },
      ),
    );
  const { save, reset, error } = useSave({
    unit,
    path,
    latest,
    gone,
    unshown,
    view,
    setDraft,
    onSaved,
    action,
    setAction,
  });
  return (
    <div
      data-slot="file-editor"
      className="@container flex min-h-0 flex-1 flex-col [&>[role=alert]]:m-2"
      // Require an explicit button click (never Ctrl+S) to overwrite a remote conflict.
      onKeyDown={onSaveShortcut(() => {
        if (canWrite.allowed && mode === "save") save("save");
      })}
    >
      {/* A long notice over a phone's keyboard scrolls away from the text; the foot stays. */}
      <div className="flex min-h-0 flex-1 flex-col phone:overflow-y-auto [&>[role=alert]]:m-2">
        <Notices
          gone={gone}
          unshown={read !== null}
          changed={view.changedOnDisk}
          dirty={view.dirty}
          recheck={recheck}
          onClose={() => guarded(onClose)}
          onCompare={() => onAsk("compare")}
          onCopy={() => void copy(view.text, "Text")}
          onSaveAs={() => onAsk("saveAs")}
          onDownload={() => downloadAs(unit, path, nameOf(path))}
          onReload={() => {
            reset();
            setDraft(() => null);
          }}
        />
        <FileCode
          path={path}
          text={view.text}
          view={code}
          checking={canWrite.state === "checking"}
          onChange={canWrite.allowed ? changeText : undefined}
          onSteps={setSteps}
        />
        {isDiskFull(error) ? (
          <ProblemBanner
            className="phone:order-first"
            error={error}
            title="Not saved: the volume is full"
            hint="Your changes are still here. Free up space on the volume or raise its disk limit, then save again."
          />
        ) : (
          <ProblemBanner className="phone:order-first" error={error} />
        )}
      </div>
      <EditorActions
        path={path}
        code={code.ref}
        steps={steps}
        dirty={view.dirty}
        mode={mode}
        canWrite={canWrite}
        canRestart={canRestart}
        action={action}
        powerLocked={power !== undefined && action !== "saveAndRestart"}
        onDiscard={() => onAsk("discard")}
        onSave={() => save("save")}
        onSaveAndRestart={() => save("saveAndRestart")}
      />
      <EditorDialogs
        unit={unit}
        path={path}
        disk={latest.file.text}
        view={view}
        comparing={asking === "compare"}
        savingAs={asking === "saveAs"}
        discarding={asking === "discard"}
        leave={leave}
        clearDraft={clearDraft}
        onCompared={() => onAsk(null)}
        onSavedAs={() => onAsk(null)}
        onKeepDiscard={() => onAsk(null)}
        onConfirmDiscard={() => {
          clearDraft();
          reset();
          onAsk(null);
          // Discard unmounts its trigger button; return focus into the editor rather than <body>.
          requestAnimationFrame(() => code.ref.current?.focus());
        }}
        onOpen={onOpen}
      />
    </div>
  );
}

/** Why there is no text to edit: still loading or failed, or not text at all. */
function NoText({
  unit,
  path,
  content,
  fallback,
}: {
  readonly unit: string;
  readonly path: string;
  readonly content: FileRead["content"] | undefined;
  readonly fallback: ReactNode;
}) {
  if (content === undefined) return fallback;
  return (
    <DownloadState
      unit={unit}
      path={path}
      title="Cannot edit in browser"
      reason={content.kind === "opaque" ? content.reason : ""}
    />
  );
}

/**
 * Too large to edit, or grown so since it was listed: paged read-only. A draft of it stays in the
 * editor, the only copy of those edits.
 */
/** A read that failed since the file opened: its error, and the way to read it again. */
const recheckOf = (content: {
  readonly isError: boolean;
  readonly error: unknown;
  readonly refetch: () => Promise<unknown>;
}) => (content.isError ? { error: content.error, retry: () => void content.refetch() } : null);

const pagedOf = (file: {
  readonly previewing: boolean;
  readonly drafted: boolean;
  readonly editable: boolean;
  readonly error: unknown;
}) => !file.previewing && !file.drafted && (!file.editable || unreadable(file.error));

/** An SVG is a picture and text both: shown as a picture, its source a menu entry away. */
const sourceEntries = ({
  source,
  dirty,
  onSource,
}: {
  readonly source: boolean;
  readonly dirty: boolean;
  readonly onSource: (source: boolean) => void;
}): ReadonlyArray<MenuEntry> => [
  source
    ? {
        key: "preview",
        label: "Show preview",
        icon: "image",
        group: "view",
        disabled: dirty,
        reason: "Save or discard your edits to see the file as it is on disk.",
        onSelect: () => onSource(false),
      }
    : {
        key: "source",
        label: "Edit source",
        icon: "code",
        group: "view",
        onSelect: () => onSource(true),
      },
];

/**
 * Whether the file shows as itself (an image, video or audio file) or as text. Unsaved edits always
 * show as text, whatever the file is named, so a draft never hides behind a player. An SVG small
 * enough to edit is both: it opens on its source only when asked.
 */
const useShown = (path: string, editable: boolean, dirty: boolean) => {
  const media = Media.of(path);
  const svg = media?.contentType === "image/svg+xml" && (editable || dirty);
  const [source, setSource] = useState(dirty);
  return {
    /** What the file shows as, when it shows as itself. */
    preview: dirty || (svg && source) ? undefined : media,
    sourceMenu: svg ? sourceEntries({ source, dirty, onSource: setSource }) : [],
  };
};

/** Download needs the file on disk; the other entries need its text on screen. */
const fileEntries = ({
  text,
  gone,
  write,
  onDownload,
  onSaveAs,
}: {
  readonly text: boolean;
  readonly gone: boolean;
  readonly write: Capability;
  readonly onDownload: () => void;
  readonly onSaveAs: () => void;
}): ReadonlyArray<MenuEntry> => {
  const download: MenuEntry = {
    key: "download",
    label: "Download",
    icon: "download",
    group: "file",
    disabled: gone,
    reason: "This file was deleted or moved.",
    onSelect: onDownload,
  };
  if (!text) return [download];
  return [
    download,
    {
      key: "saveAs",
      label: "Save as…",
      icon: "duplicate",
      group: "file",
      disabled: !write.allowed,
      reason: write.reason,
      onSelect: onSaveAs,
    },
  ];
};

/** The desktop offers it beside Save, where a phone has no room for three. */
const discardEntries = (
  offered: boolean,
  saving: boolean,
  onSelect: () => void,
): ReadonlyArray<MenuEntry> =>
  offered
    ? [
        {
          key: "discard",
          label: "Discard changes…",
          icon: "undo",
          group: "file",
          danger: true,
          disabled: saving,
          onSelect,
        },
      ]
    : [];

function OpenFileMenu({
  unit,
  path,
  pin,
  code,
  gone,
  dirty,
  saving,
  entries,
  onAsk,
}: {
  readonly unit: string;
  readonly path: string;
  readonly pin: Pin | null | undefined;
  /** `null` while no text is on screen. */
  readonly code: CodeView | null;
  readonly gone: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly onAsk: (asking: Asking) => void;
}) {
  const write = useCapability({ action: "files.write", targets: { unit } });
  const phone = useShell() === "phone";
  return (
    <FileMenu
      pin={pin}
      text={code}
      entries={[
        ...fileEntries({
          text: code !== null,
          gone,
          write,
          onDownload: () => downloadAs(unit, path, nameOf(path)),
          onSaveAs: () => onAsk("saveAs"),
        }),
        ...discardEntries(phone && dirty, saving, () => onAsk("discard")),
        ...entries,
      ]}
    />
  );
}

const openOf = (
  kept: ReturnType<typeof shownOf>,
  draft: EditorDraft | null,
  recheck: ReturnType<typeof recheckOf>,
  saving: boolean,
) =>
  kept === null
    ? null
    : { ...kept, state: editorStateOf(kept.latest, kept.unshown, draft, recheck, saving) };

export function FileEditor({
  unit,
  path,
  size,
  pin,
  entries = [],
  back,
  onClose,
  onOpen,
}: {
  readonly unit: string;
  readonly path: string;
  readonly size: number;
  readonly pin?: Pin | null;
  /** What the pane around the editor adds to the file's menu. */
  readonly entries?: ReadonlyArray<MenuEntry>;
  readonly back?: ReactNode;
  readonly onClose: () => void;
  readonly onOpen: (path: string, size: number) => void;
}) {
  const [bytes, setSaved] = useSavedSize(path, size);
  // The size as last saved: a file brought back under the limit by a save opens in the editor again.
  const editable = bytes <= EDITABLE_BYTES;
  // Store the draft above the editor so a non-text read cannot discard it, and persist it in sessionStorage across 401 re-logins.
  const person = useQuery(meQuery).data?.person.id;
  const [draft, setDraft, clearDraft] = useKeptDraft(person, unit, path);
  const { preview, sourceMenu } = useShown(path, editable, draft !== null);
  const previewing = preview !== undefined;
  const content = useQuery({ ...fileContentQuery(unit, path), enabled: editable && !previewing });
  const loaded = content.data;
  const kept = previewing ? null : shownOf(editable, loaded, draft, content.error);
  const recheck = recheckOf(content);
  const [action, setAction] = useState<SaveAction | null>(null);
  const open = openOf(kept, draft, recheck, action !== null);
  const code = useCodeView();
  const [asking, setAsking] = useState<Asking>(null);
  if (pagedOf({ previewing, drafted: draft !== null, editable, error: content.error })) {
    return (
      <LargeFileViewer
        key={path}
        unit={unit}
        path={path}
        size={bytes}
        limit={EDITABLE_BYTES}
        code={code}
        pin={pin}
        entries={[...sourceMenu, ...entries]}
        back={back}
        onClose={() => guarded(onClose)}
        onSize={setSaved}
      />
    );
  }
  return (
    <section aria-label={path} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <FileHeader
        path={path}
        unsaved={open?.state.view.dirty}
        back={back}
        onClose={() => guarded(onClose)}
      >
        {previewing ? null : (
          <span className="mr-2 hidden text-xs text-muted-foreground desk:@sm:inline-flex">
            <DataSize bytes={bytes} />
          </span>
        )}
        <OpenFileMenu
          unit={unit}
          path={path}
          pin={pin}
          code={open === null ? null : code}
          gone={isNotFound(content.error)}
          dirty={open?.state.view.dirty === true}
          saving={action !== null}
          entries={[...sourceMenu, ...entries]}
          onAsk={setAsking}
        />
      </FileHeader>
      {previewing ? (
        <MediaPreview unit={unit} path={path} size={bytes} media={preview} />
      ) : open === null ? (
        <NoText
          unit={unit}
          path={path}
          content={loaded?.content}
          fallback={
            <Loaded query={content} className="m-3">
              {() => null}
            </Loaded>
          }
        />
      ) : (
        <Editor
          unit={unit}
          path={path}
          {...open}
          recheck={recheck}
          code={code}
          asking={asking}
          onAsk={setAsking}
          action={action}
          setAction={setAction}
          onDraft={setDraft}
          clearDraft={clearDraft}
          onSaved={setSaved}
          onClose={onClose}
          onOpen={onOpen}
        />
      )}
    </section>
  );
}
