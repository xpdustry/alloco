import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

import { cn } from "../cn.ts";

/*
 * ReUI's alert, restyled to the panel's callout: a tint of the tone over the surface beneath, a
 * firmer edge, the title in the tone's ink and the body a step below the foreground. Feature code
 * reaches it through ui/Callout.tsx, which picks the icon, the live region and the layout.
 */
const alertVariants = cva("relative border text-callout-body", {
  variants: {
    variant: {
      default: "bg-card text-card-foreground",
      note: "border-note-border bg-note-surface [--alert-ink:var(--note)] [--alert-title:var(--foreground)]",
      destructive:
        "border-destructive-border bg-destructive-surface [--alert-ink:var(--destructive-foreground)]",
      info: "border-info-border bg-info-surface [--alert-ink:var(--info-foreground)]",
      success: "border-success-border bg-success-surface [--alert-ink:var(--success-foreground)]",
      warning: "border-warning-border bg-warning-surface [--alert-ink:var(--warning-foreground)]",
      invert:
        "border-invert bg-invert text-invert-foreground [&_[data-slot=alert-description]]:text-invert-foreground/70",
    },
    layout: {
      // Laid out in styles/callout.css: actions beside the text once the callout has room.
      block: "rounded-xl px-4 py-3.5 text-sm in-data-[slot=card]:rounded-lg",
      // One wrapping line inside a card or row: icon, text, then actions at the end.
      inline: "flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-md px-3 py-2 text-xs",
    },
  },
  defaultVariants: {
    variant: "default",
    layout: "block",
  },
});

function Alert({
  className,
  variant,
  layout,
  role = "alert",
  children,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  const block = (layout ?? "block") === "block";
  return (
    <div
      data-slot="alert"
      data-layout={block ? "block" : "inline"}
      role={role}
      className={cn(alertVariants({ variant, layout }), className)}
      {...props}
    >
      {block ? <div data-slot="alert-grid">{children}</div> : children}
    </div>
  );
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-title"
      className={cn("font-semibold tracking-tight wrap-anywhere", className)}
      {...props}
    />
  );
}

function AlertDescription({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-description"
      className={cn("min-w-0 wrap-anywhere [&_p]:leading-relaxed [&>*+*]:mt-1", className)}
      {...props}
    />
  );
}

function AlertAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-action"
      className={cn(
        "flex flex-wrap items-center gap-2 empty:hidden in-data-[layout=inline]:pointer-coarse:-my-1.5",
        className,
      )}
      {...props}
    />
  );
}

export { Alert, AlertTitle, AlertDescription, AlertAction };
