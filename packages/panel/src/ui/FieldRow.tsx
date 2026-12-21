import { useId, type ComponentProps, type ReactNode } from "react";

import { cn } from "./cn.ts";
import { FieldLabel } from "./shadcn/field.tsx";

/** Names a control after its row: the ID for its label and the notes that describe it. */
type Control = (id: string, describedBy: string | undefined) => ReactNode;

const LABEL = "text-sm font-medium wrap-anywhere";

/** A row whose content takes its full width: a slider, a list, or a form's notices. Gone while empty. */
export function WideRow({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="field-row"
      className={cn(
        "flex flex-col gap-3 px-4 py-3.5 empty:hidden [[data-slot=field-row]+&]:border-t",
        className,
      )}
      {...props}
    />
  );
}

interface NoteProps {
  /** A note under the control. `error` takes its place while there is one. */
  readonly hint?: ReactNode;
  readonly error?: string | null | undefined;
  /** A button about the control, under it and after its note. */
  readonly action?: ReactNode;
}

function Note({ id, hint, error, action }: NoteProps & { readonly id: string }) {
  const failed = error !== undefined && error !== null;
  const note =
    failed || hint !== undefined ? (
      <p
        id={id}
        className={
          failed ? "text-xs wrap-anywhere text-destructive" : "text-xs text-muted-foreground"
        }
      >
        {failed ? error : hint}
      </p>
    ) : null;
  if (action === undefined) return note;
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 pt-1.5">{note}</div>
      {action}
    </div>
  );
}

/**
 * A setting on one line: its name and what it does on the left, its control on the right. When the
 * row itself is narrow (a phone, a half-width card), the control drops below the name.
 *
 * Pass a function for an input, select or textarea: the name labels it and it fills an 18rem column.
 * With `inline` it keeps its size beside the name instead, for a switch. Pass plain content for a
 * value, a checkbox or buttons that name themselves.
 */
export function FieldRow({
  label,
  description,
  hint,
  error,
  action,
  value,
  inline = false,
  className,
  children,
}: NoteProps & {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  /** Shown instead of the control to someone who may see the setting but not change it. */
  readonly value?: ReactNode;
  readonly inline?: boolean;
  readonly className?: string | undefined;
  readonly children?: Control | ReactNode;
}) {
  const id = useId();
  const aboutId = `${id}-about`;
  const noteId = `${id}-note`;
  const failed = error !== undefined && error !== null;
  const noted = failed || hint !== undefined;
  // A description keeps room to read before the value wraps; a bare name needs only its own.
  const described = description !== undefined;
  const describedBy =
    [described && aboutId, noted && noteId].filter((each) => each !== false).join(" ") || undefined;
  const content = value === undefined ? children : <span className="text-sm">{value}</span>;
  const labelled = typeof content === "function";
  const column = labelled && !inline;
  return (
    <div
      data-slot="field-row"
      data-invalid={failed || undefined}
      className={cn("@container/row unfold-ends [[data-slot=field-row]+&]:border-t", className)}
    >
      <div
        className={cn(
          "flex min-h-14 items-center gap-x-6 gap-y-2.5 px-4 py-2.5",
          // A control takes the row's width below its name; a value or a button wraps only when it must.
          column
            ? "@max-lg/row:flex-col @max-lg/row:items-stretch @max-lg/row:py-3.5 @lg/row:has-data-value-list:items-start"
            : "flex-wrap justify-between",
        )}
      >
        <div
          className={cn(
            "flex min-w-0 flex-col gap-0.5",
            column ? "flex-1" : described ? "grow basis-52" : "grow",
          )}
        >
          {labelled ? (
            <FieldLabel htmlFor={id} className={LABEL}>
              {label}
            </FieldLabel>
          ) : (
            <span className={LABEL}>{label}</span>
          )}
          {described ? (
            <p id={aboutId} className="text-xs text-pretty text-muted-foreground">
              {description}
            </p>
          ) : null}
        </div>
        {/* A control fills one column, 18rem or half the row, with its note under it; a value or buttons keep their size. */}
        <div
          className={cn(
            "flex min-w-0 flex-col gap-1.5",
            column
              ? "w-72 max-w-1/2 @max-lg/row:w-full @max-lg/row:max-w-full"
              : "max-w-full items-end @max-sm/row:has-[.pills-track>:nth-child(4)]:w-full",
          )}
        >
          {labelled ? (
            content(id, describedBy)
          ) : (
            <div className="flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2 wrap-anywhere has-[.pills-track>:nth-child(4)]:@max-sm/row:w-full">
              {content}
            </div>
          )}
          <Note id={noteId} error={error} hint={hint} action={action} />
        </div>
      </div>
    </div>
  );
}
