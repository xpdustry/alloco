import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type SyntheticEvent,
} from "react";

import { useLeaveGuard } from "../navigation/router.ts";
import { announce } from "./Announcer.tsx";
import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { revealFocus } from "./viewport.ts";

interface Unsaved {
  /** Whether the form holds changes it has not saved. The pill shows only while one does. */
  readonly dirty: boolean;
  readonly save: () => void;
  /** Puts the form back to what is saved, and clears its last save error. */
  readonly reset: () => void;
  /** The save is on its way. */
  readonly saving?: boolean;
  /** Save waits, for a field to be corrected or newer data to be reviewed. */
  readonly blocked?: boolean;
}

/** A dirty form as the pill sees it. Its handlers follow the form's renders without re-registering. */
interface Form {
  save: () => void;
  reset: () => void;
  saving: boolean;
  blocked: boolean;
}

/** Every form on the page with unsaved changes, in the order they became dirty. */
type Held = ReadonlyArray<Readonly<Form>>;

const forms = new Map<string, Form>();
let held: Held | null = null;
const listeners = new Set<() => void>();

const publish = () => {
  held = forms.size === 0 ? null : [...forms.values()];
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const useHeld = () => useSyncExternalStore(subscribe, () => held);

/** The field edited last in any of the forms, where focus belongs once the pill goes. */
let edited: HTMLElement | null = null;

const onInput = (event: SyntheticEvent) => {
  if (event.target instanceof HTMLElement) edited = event.target;
  // Tells the shell this form's changes are the pill's to ask about.
  event.currentTarget.setAttribute("data-unsaved", "");
};

/**
 * Hands a form's unsaved changes to the shell's one floating pill, which offers Save and Discard for
 * every form on the page and asks before anyone leaves with them. Forms keep their errors in their
 * rows. Put the returned `onInput` on the form, so the pill can hand focus back to the edited field.
 */
export const useUnsaved = (unsaved: Unsaved) => {
  const owner = useId();
  const { dirty, save, reset, saving = false, blocked = false } = unsaved;
  const latest = useRef<Form>({ save, reset, saving, blocked });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keeps the held form's handlers current each render; the pill repaints only when its buttons change.
  useEffect(() => {
    latest.current = { save, reset, saving, blocked };
    const form = forms.get(owner);
    if (form === undefined) return;
    const repaint = form.saving !== saving || form.blocked !== blocked;
    Object.assign(form, latest.current);
    if (repaint) publish();
  }, [owner, save, reset, saving, blocked]);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- holds the form in the shell's pill, which lives outside the page, for as long as it is dirty.
  useEffect(() => {
    if (!dirty) return;
    forms.set(owner, { ...latest.current });
    publish();
    return () => {
      forms.delete(owner);
      publish();
    };
  }, [owner, dirty]);
  return { onInput };
};

/** Hands focus from the pill back to the edited field, or else to where it came from. */
const useFocusReturn = (open: boolean) => {
  const pill = useRef<HTMLDivElement>(null);
  const before = useRef<HTMLElement | null>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- hands focus back to the field once the pill it was in turns inert.
  useEffect(() => {
    if (open) return;
    const back = before.current === null ? null : (edited ?? before.current);
    before.current = null;
    edited = null;
    const active = document.activeElement;
    const lost = active === null || active === document.body || pill.current?.contains(active);
    if (lost === true && back?.isConnected === true) back.focus();
  }, [open]);
  return {
    pill,
    onFocus: (event: FocusEvent) => {
      const from = event.relatedTarget;
      if (from instanceof HTMLElement && !pill.current?.contains(from)) before.current = from;
    },
  };
};

/** The shell's one pill for unsaved changes, centred at the foot of the content. */
export function UnsavedPill() {
  const current = useHeld();
  const open = current !== null;
  const leave = useLeaveGuard(open);
  const { pill, onFocus } = useFocusReturn(open);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- tells a screen reader once that the page now holds unsaved changes, and keeps the pill off the field being typed in.
  useEffect(() => {
    if (!open) return;
    announce("Unsaved changes");
    revealFocus();
  }, [open]);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- a save that lands lets the navigation that waited for it go on.
  useEffect(() => {
    if (!open && leave.waiting) leave.discard();
  }, [open, leave]);
  // Keeps its buttons as they were while it slides away, then leaves the page.
  const [last, setLast] = useState(current);
  if (current !== null && current !== last) setLast(current);
  const shown = current ?? last;
  const saving = shown?.some((form) => form.saving) ?? false;
  const blocked = shown?.some((form) => form.blocked) ?? false;
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- removes the pill once its exit settles, or at once when nothing moves: cleared before it slid in, or reduced motion.
  useEffect(() => {
    if (open) return;
    let closing = true;
    const exit = pill.current?.getAnimations() ?? [];
    void Promise.allSettled(exit.map((each) => each.finished)).then(() => {
      if (closing) setLast(null);
    });
    return () => {
      closing = false;
    };
  }, [open, pill]);
  const save = () => {
    for (const form of current ?? []) form.save();
  };
  const reset = () => {
    for (const form of current ?? []) form.reset();
  };
  return (
    <>
      {shown === null ? null : (
        <div
          ref={pill}
          role="region"
          aria-label="Unsaved changes"
          data-unsaved-pill=""
          inert={!open}
          onFocus={onFocus}
          className={cn(
            "absolute left-1/2 z-30 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-foreground/15 bg-popover py-1 pr-1 pl-3 text-sm text-popover-foreground",
            "transition duration-200 ease-out motion-reduce:transition-none starting:translate-y-4 starting:opacity-0 tight:not-focus-within:hidden",
            !open && "pointer-events-none translate-y-4 opacity-0",
          )}
        >
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning-foreground" />
          <span className="mx-1.5 truncate">Unsaved changes</span>
          <Button
            variant="ghost"
            className="shrink-0 rounded-full px-2.5 text-muted-foreground"
            disabled={saving}
            onClick={reset}
          >
            Discard
          </Button>
          <Button
            variant="brand"
            className="shrink-0 rounded-full px-3.5"
            loading={saving}
            disabled={blocked}
            onClick={save}
          >
            Save
          </Button>
        </div>
      )}
      {/* Leaving mid-save waits for it: the change is already on its way, so it can't be discarded. */}
      {leave.asking && !saving ? (
        <ConfirmDialog
          title="Discard unsaved changes?"
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          pending={false}
          onConfirm={() => {
            reset();
            leave.discard();
          }}
          onClose={leave.keep}
        >
          <p>Your changes on this page have not been saved.</p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
