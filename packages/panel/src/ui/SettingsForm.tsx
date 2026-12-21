import type { ReactNode } from "react";

import { announce } from "./Announcer.tsx";
import { ChangedSince } from "./ChangedSince.tsx";
import { WideRow } from "./FieldRow.tsx";
import { FormProblem } from "./ProblemBanner.tsx";
import { useUnsaved } from "./UnsavedPill.tsx";

/**
 * The rows of a settings page that save together. It has no button of its own: the shell's pill saves
 * and discards it, and so does Enter in a field. A newer version and a failed save show at its foot.
 */
export function SettingsForm({
  name,
  dirty,
  problem = null,
  moved = false,
  save,
  onSave,
  onReset,
  children,
}: {
  /** What the pill calls these settings: the group's title. */
  readonly name: string;
  readonly dirty: boolean;
  /** Why it cannot be saved as it stands. Its row shows it. */
  readonly problem?: string | null;
  /** Someone else changed these settings since the edit began. */
  readonly moved?: boolean;
  readonly save: {
    readonly error: unknown;
    readonly reset: () => void;
  };
  /** The save is over, landed or refused, once this settles. */
  readonly onSave: () => Promise<unknown> | undefined;
  readonly onReset: () => void;
  readonly children: ReactNode;
}) {
  const blocked = problem !== null || moved;
  const reset = () => {
    onReset();
    save.reset();
  };
  const { form, frozen, submit } = useUnsaved({ name, dirty, save: onSave, reset, blocked });
  return (
    <form
      {...form}
      className="outline-none"
      onSubmit={(event) => {
        event.preventDefault();
        // The row shows the problem as it happens; Enter is when to say it out loud.
        if (problem !== null) announce(problem);
        else if (dirty && !blocked) submit();
      }}
    >
      {children}
      <WideRow data-form-notice="" tabIndex={-1} className="outline-none">
        {/* A save's own answer is newer too, until the form takes it in. */}
        <ChangedSince moved={moved && !frozen} onRestart={reset} />
        <FormProblem error={save.error} />
      </WideRow>
      {/* Without a submit button, Enter saves only a form with a single field. */}
      <button type="submit" hidden />
    </form>
  );
}
