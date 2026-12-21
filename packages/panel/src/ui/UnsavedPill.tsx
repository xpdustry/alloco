import { notifyManager } from "@tanstack/react-query";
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
import { useShell } from "../navigation/shell.ts";
import { announce } from "./Announcer.tsx";
import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { useFocusAfter } from "./frozen.ts";
import { revealFocus } from "./viewport.ts";

interface Unsaved {
  /** What the pill calls this form's changes. */
  readonly name: string;
  /** Whether the form holds changes it has not saved. The pill shows only while one does. */
  readonly dirty: boolean;
  /** Called only while the form is dirty and not blocked. The save is over once it settles. */
  readonly save: () => Promise<unknown> | undefined;
  /** Puts the form back to what is saved, and clears its last save error. */
  readonly reset: () => void;
  /** Save waits, for a field to be corrected or newer data to be reviewed. */
  readonly blocked?: boolean;
}

/** A dirty form as the pill sees it. Its handlers follow the form's renders without re-registering. */
interface Form {
  name: string;
  save: Unsaved["save"];
  reset: () => void;
  blocked: boolean;
  /** Brings the form, and what blocks it, into view. */
  show: () => void;
}

/** Every form on the page with unsaved changes, in the order they became dirty. */
interface Held {
  readonly forms: ReadonlyArray<Readonly<Form>>;
  readonly saving: boolean;
}

const forms = new Map<string, Form>();
/**
 * The forms being saved, frozen from the click on so what lands is what was there. They go one at a
 * time: two on a page can share a revision (an organisation's name and its recipes), and the first
 * save moves it.
 */
let turns: ReadonlyArray<string> = [];
let held: Held | null = null;
const listeners = new Set<() => void>();

const publish = () => {
  held = forms.size === 0 ? null : { forms: [...forms.values()], saving: turns.length > 0 };
  for (const listener of listeners) listener();
};

/** Once React has drawn what the queries answered, so the next form saves over that revision. */
const drawn = () => new Promise<void>((resolve) => notifyManager.schedule(resolve));

const saveForms = async (owners: Iterable<string>) => {
  const idle = turns.length === 0;
  turns = [...new Set([...turns, ...owners])];
  publish();
  if (!idle) return;
  for (let owner = turns[0]; owner !== undefined; owner = turns[0]) {
    const form = forms.get(owner);
    try {
      // A form can be blocked since the click, by a newer version of what it shows.
      if (form?.blocked === false) await form.save();
    } catch {
      // The form says why.
    }
    await drawn();
    turns = turns.slice(1);
    publish();
  }
};

const saveAll = () => void saveForms(forms.keys());

const resetAll = () => {
  for (const form of forms.values()) form.reset();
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
};

/** Goes to what holds the form back: a field to correct, else an alert or what is said at its foot. */
const showForm = (form: HTMLFormElement | null) => {
  const wrong = form?.querySelector<HTMLElement>("[aria-invalid=true]");
  const said = form?.querySelector<HTMLElement>(
    "[role=alert][tabindex],[data-form-notice]:not(:empty)",
  );
  const target = wrong ?? said ?? form;
  target?.scrollIntoView({ block: target === form ? "start" : "center" });
  target?.focus({ preventScroll: true });
};

/**
 * Hands a form's unsaved changes to the shell's one floating pill, which offers Save and Discard for
 * every form on the page and asks before anyone leaves with them. Forms keep their errors in their
 * rows. Spread `form` on it, so the pill can find it, freeze it while it is saved and hand focus back
 * to the edited field. `SettingsForm` does all of this for a settings page.
 */
export const useUnsaved = (unsaved: Unsaved) => {
  const owner = useId();
  const ref = useRef<HTMLFormElement>(null);
  const { name, dirty, save, reset, blocked = false } = unsaved;
  const show = () => showForm(ref.current);
  const latest = useRef<Form>({ name, save, reset, blocked, show });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keeps the held form's handlers current each render; the pill repaints only when what it shows changes.
  useEffect(() => {
    latest.current = { ...latest.current, name, save, reset, blocked };
    const form = forms.get(owner);
    if (form !== undefined) {
      const repaint = form.name !== name || form.blocked !== blocked;
      Object.assign(form, latest.current);
      if (repaint) publish();
    }
  }, [owner, name, save, reset, blocked]);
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
  // Free again with the render that shows it saved, so its field can take focus back.
  const frozen = useSyncExternalStore(subscribe, () => turns.includes(owner)) && dirty;
  useFocusAfter(frozen);
  return {
    form: { ref, onInput, inert: frozen, tabIndex: -1, "aria-label": name },
    frozen,
    /** Saves this form alone, after any already on their way. */
    submit: () => void saveForms([owner]),
  };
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

const NAME =
  "touch-target relative min-w-0 truncate rounded-sm focus-ring hover:underline phone:min-w-11";

/** Each form's name, leading to it. A phone has room for one: the next to visit, blocked ones first. */
function Names({ forms: all }: { readonly forms: Held["forms"] }) {
  const phone = useShell() === "phone";
  const [visited, setVisited] = useState<string | null>(null);
  if (phone) {
    const order = all.toSorted((a, b) => Number(b.blocked) - Number(a.blocked));
    const next = order[(order.findIndex((form) => form.name === visited) + 1) % order.length];
    if (next === undefined) return null;
    const more = all.length - 1;
    return (
      <button
        type="button"
        aria-label={`Show ${next.name}${more === 0 ? "" : `, and ${more} more`}`}
        className={cn(NAME, "flex")}
        onClick={() => {
          next.show();
          setVisited(next.name);
        }}
      >
        <span className="truncate">{next.name}</span>
        {more === 0 ? null : (
          <span className="shrink-0 text-muted-foreground tabular-nums">&nbsp;+{more}</span>
        )}
      </button>
    );
  }
  return all.map((form, index) => (
    <button
      key={form.name}
      type="button"
      aria-label={`Show ${form.name}`}
      className={NAME}
      onClick={form.show}
    >
      {form.name}
      {index < all.length - 1 ? ",\u00a0" : null}
    </button>
  ));
}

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
  const saving = shown?.saving ?? false;
  const blocked = shown?.forms.some((form) => form.blocked) ?? false;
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
            "absolute left-1/2 z-30 flex w-max max-w-11/12 -translate-x-1/2 items-center gap-0.5 rounded-full border border-foreground/15 bg-popover py-1 pr-1 pl-3 text-sm text-popover-foreground",
            "transition duration-200 ease-panel motion-reduce:transition-none starting:translate-y-4 starting:opacity-0 tight:not-focus-within:hidden",
            !open && "pointer-events-none translate-y-4 opacity-0",
          )}
        >
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning-foreground" />
          <span className="mx-1.5 flex min-w-0 items-baseline">
            <span className="shrink-0 phone:sr-only">Unsaved:&nbsp;</span>
            <Names forms={shown.forms} />
          </span>
          <Button
            variant="ghost"
            className="shrink-0 rounded-full px-2.5 text-muted-foreground"
            disabled={saving}
            onClick={resetAll}
          >
            Discard
          </Button>
          <Button
            variant="brand"
            className="shrink-0 rounded-full px-3.5"
            loading={saving}
            disabled={blocked}
            onClick={saveAll}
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
            resetAll();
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
