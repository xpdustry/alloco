import type { RefObject } from "react";

import type { Capability } from "../api/capabilities.ts";
import { useShell } from "../navigation/shell.ts";
import { Button } from "../ui/Button.tsx";
import type { CodeHandle, EditSteps } from "../ui/CodeMirrorEditor.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { useScrollEdges } from "../ui/scrollEdges.ts";
import { useKeyboardOpen } from "../ui/viewport.ts";
import { typingKeysOf } from "./typingKeys.ts";

export type SaveAction = "save" | "saveAndRestart";

export const savingOf = (action: SaveAction | null) => ({
  busy: action !== null,
  save: action === "save",
  saveAndRestart: action === "saveAndRestart",
});

export type SaveMode = "save" | "overwrite" | "recreate";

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

const SAVE_KEYS = "Control+s Meta+s";

interface ActionsProps {
  readonly path: string;
  readonly code: RefObject<CodeHandle | null>;
  readonly steps: EditSteps;
  readonly dirty: boolean;
  readonly mode: SaveMode;
  readonly canWrite: Capability;
  readonly canRestart: Capability;
  readonly action: SaveAction | null;
  readonly powerLocked: boolean;
  readonly onDiscard: () => void;
  readonly onSave: () => void;
  readonly onSaveAndRestart: () => void;
}

function DeskActions({
  dirty,
  mode,
  canWrite,
  canRestart,
  action,
  powerLocked,
  onDiscard,
  onSave,
  onSaveAndRestart,
}: ActionsProps) {
  const saving = savingOf(action);
  return (
    <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-1.5 border-t px-2">
      {dirty ? (
        <div className="flex items-center gap-1">
          <span
            role="status"
            className="flex items-center gap-1.5 pl-1 text-xs text-warning-foreground"
          >
            <span aria-hidden className="size-1.5 rounded-full bg-current" />
            <span>
              Unsaved<span className="@max-md:sr-only"> changes</span>
            </span>
          </span>
          <Button size="toolbar" variant="ghost" disabled={saving.busy} onClick={onDiscard}>
            Discard
          </Button>
        </div>
      ) : null}
      {/* Moves to a row of its own, as a pair, when both groups do not fit. */}
      <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-1.5">
        <GatedButton
          gate={canRestart}
          size="toolbar"
          disabled={!dirty || saving.busy || powerLocked}
          loading={saving.saveAndRestart}
          onClick={onSaveAndRestart}
        >
          <Icon name="restart" />
          {RESTART_LABELS[mode]}
        </GatedButton>
        <GatedButton
          gate={canWrite}
          size="toolbar"
          variant="default"
          aria-keyshortcuts={mode === "save" ? SAVE_KEYS : undefined}
          disabled={!dirty || saving.busy}
          loading={saving.save}
          onClick={onSave}
        >
          {SAVE_LABELS[mode]}
        </GatedButton>
      </div>
    </div>
  );
}

/** The white button a phone saves with, at its foot or beside the typing keys. */
function PhoneSave({
  mode,
  canWrite,
  action,
  className,
  onSave,
}: Pick<ActionsProps, "mode" | "canWrite" | "action" | "onSave"> & {
  readonly className: string;
}) {
  const saving = savingOf(action);
  return (
    <GatedButton
      gate={canWrite}
      variant="default"
      aria-label={SAVE_LABELS[mode]}
      aria-keyshortcuts={mode === "save" ? SAVE_KEYS : undefined}
      disabled={saving.busy}
      loading={saving.save}
      wrapper={className}
      className={className}
      onClick={onSave}
    >
      {mode === "recreate" ? "Save as new" : SAVE_LABELS[mode]}
    </GatedButton>
  );
}

function CommandKey({
  label,
  icon,
  idle = false,
  onPress,
}: {
  readonly label: string;
  readonly icon: IconName;
  readonly idle?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Button
      size="icon"
      variant="ghost"
      aria-label={label}
      disabled={idle}
      focusableWhenDisabled
      onClick={onPress}
    >
      <Icon name={icon} className="size-4.5" />
    </Button>
  );
}

/**
 * Lies on a phone's keyboard while a file is typed in: take back, do again, indent, and what the
 * keyboard hides behind its number keys. Save stands at its end from the first change on, so nothing
 * above moves. No press here takes the focus, which would shut the keyboard.
 */
function TypingBar({ path, code, steps, dirty, ...save }: ActionsProps) {
  const { beyond, watch, onScroll } = useScrollEdges("x");
  const press = (key: "undo" | "redo" | "indent" | "outdent") => () => code.current?.[key]();
  return (
    <div
      role="toolbar"
      aria-label="Typing keys"
      data-chrome-bar=""
      data-typing-bar=""
      className="flex shrink-0 items-center gap-2 border-t bg-card py-1.5 pr-2 pl-1"
      onMouseDown={(event) => event.preventDefault()}
    >
      {/* As tall as a finger's target, which its scrolling would clip. */}
      <div className="relative -my-1 min-w-0 flex-1">
        <div
          ref={watch}
          onScroll={onScroll}
          className="no-scrollbar flex items-center gap-2 overflow-x-auto overscroll-x-contain py-1 pl-1"
        >
          <CommandKey label="Undo" icon="undo" idle={!steps.undo} onPress={press("undo")} />
          <CommandKey label="Redo" icon="redo" idle={!steps.redo} onPress={press("redo")} />
          <CommandKey label="Indent" icon="indent" onPress={press("indent")} />
          {typingKeysOf(path).map((key) => (
            <Button
              key={key}
              size="icon"
              variant="secondary"
              aria-label={`Insert ${key}`}
              className="font-mono text-base"
              onClick={() => code.current?.type(key)}
            >
              {key}
            </Button>
          ))}
          {/* Last, as the one used least: a narrow phone shows the first few. */}
          <CommandKey label="Outdent" icon="outdent" onPress={press("outdent")} />
        </div>
        {beyond.start ? (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-0 w-8 bg-linear-to-r from-card to-transparent"
          />
        ) : null}
        {beyond.end ? (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-linear-to-l from-card to-transparent"
          />
        ) : null}
      </div>
      {dirty ? <PhoneSave className="shrink-0" {...save} /> : null}
    </div>
  );
}

/** Comes with the first change and goes with the save. Discard is in the file's menu. */
function PhoneFoot({
  mode,
  canRestart,
  action,
  powerLocked,
  onSaveAndRestart,
  ...save
}: ActionsProps) {
  const saving = savingOf(action);
  return (
    <div
      role="group"
      aria-label="Unsaved changes"
      data-slot="editor-foot"
      className="flex shrink-0 gap-2 border-t bg-background px-3 pt-2 pb-safe-2 transition duration-200 ease-panel motion-reduce:transition-none starting:translate-y-4 starting:opacity-0"
    >
      <GatedButton
        gate={canRestart}
        disabled={saving.busy || powerLocked}
        loading={saving.saveAndRestart}
        onClick={onSaveAndRestart}
      >
        <Icon name="restart" className="@max-sm:hidden" />
        {RESTART_LABELS[mode]}
      </GatedButton>
      <PhoneSave {...save} mode={mode} action={action} className="min-w-0 flex-1" />
    </div>
  );
}

function PhoneActions(props: ActionsProps) {
  const typing = useKeyboardOpen();
  const { dirty, canWrite } = props;
  if (typing && canWrite.allowed) return <TypingBar {...props} />;
  if (dirty) return <PhoneFoot {...props} />;
  if (canWrite.state !== "denied") return null;
  return (
    <p className="flex shrink-0 items-center gap-2 border-t px-4 pt-2.5 pb-safe-2 text-xs text-muted-foreground">
      <Icon name="lock" className="size-3.5" />
      {canWrite.reason}
    </p>
  );
}

export function EditorActions(props: ActionsProps) {
  return useShell() === "phone" ? <PhoneActions {...props} /> : <DeskActions {...props} />;
}
