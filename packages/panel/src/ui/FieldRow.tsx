import { useId, type ReactNode } from "react";

import { cn } from "./cn.ts";
import { FieldLabel } from "./shadcn/field.tsx";

/** Names a control after its row: the ID for its label and the notes that describe it. */
type Control = (id: string, describedBy: string | undefined) => ReactNode;

const LABEL = "text-sm font-medium wrap-anywhere";

/**
 * A setting on one line: its name and what it does on the left, its control on the right. When the
 * row itself is narrow (a phone, a half-width card), the control drops below the name.
 *
 * Pass a function for an input, select or textarea: the name labels it and it fills an 18rem column.
 * Pass plain content for a value, a checkbox or buttons that name themselves.
 */
export function FieldRow({
  label,
  description,
  hint,
  error,
  className,
  children,
}: {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  /** A note under the control. `error` takes its place while there is one. */
  readonly hint?: ReactNode;
  readonly error?: string | null;
  readonly className?: string | undefined;
  readonly children: Control | ReactNode;
}) {
  const id = useId();
  const aboutId = `${id}-about`;
  const noteId = `${id}-note`;
  const failed = error !== undefined && error !== null;
  const noted = failed || hint !== undefined;
  const described = description !== undefined;
  const describedBy =
    [described && aboutId, noted && noteId].filter((each) => each !== false).join(" ") || undefined;
  const labelled = typeof children === "function";
  return (
    <div
      data-slot="field-row"
      data-invalid={failed || undefined}
      className={cn("@container/row [[data-slot=field-row]+&]:border-t", className)}
    >
      <div
        className={cn(
          "flex min-h-14 items-center gap-x-6 gap-y-2.5 px-4 py-2.5",
          // A control takes the row's width below its name; a value or a button wraps only when it must.
          labelled
            ? "@max-lg/row:flex-col @max-lg/row:items-stretch @max-lg/row:py-3.5"
            : "flex-wrap justify-between",
        )}
      >
        <div className={cn("flex min-w-0 flex-col gap-0.5", labelled ? "flex-1" : "grow basis-52")}>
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
            labelled
              ? "w-72 max-w-1/2 @max-lg/row:w-full @max-lg/row:max-w-full"
              : "max-w-full items-end",
          )}
        >
          {labelled ? (
            children(id, describedBy)
          ) : (
            <div className="flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
              {children}
            </div>
          )}
          {failed ? (
            <p id={noteId} className="text-xs wrap-anywhere text-destructive">
              {error}
            </p>
          ) : hint === undefined ? null : (
            <p id={noteId} className="text-xs text-muted-foreground">
              {hint}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
