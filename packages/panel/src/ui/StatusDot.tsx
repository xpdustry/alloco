import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "./cn.ts";

const dot = cva("inline-block size-2 shrink-0 rounded-full", {
  variants: {
    tone: {
      ok: "bg-success",
      busy: "animate-pulse bg-info motion-reduce:animate-none",
      warn: "bg-warning",
      danger: "bg-destructive",
      idle: "bg-muted-foreground/50",
    },
  },
  defaultVariants: { tone: "idle" },
});

export type DotTone = NonNullable<VariantProps<typeof dot>["tone"]>;

export const STATUS_TEXT: Readonly<Record<DotTone, string>> = {
  ok: "text-success-foreground",
  busy: "text-info-foreground",
  idle: "text-muted-foreground",
  danger: "text-destructive-foreground",
  warn: "text-attention",
};

/** Highlight the whole card or row when a status needs attention. */
export const STATUS_HIGHLIGHT: Partial<Record<DotTone, string>> = {
  danger: "bg-destructive/8 hover:bg-destructive/12",
  warn: "bg-warning/6 hover:bg-warning/10",
};

export function StatusDot({
  tone,
  label,
  className,
}: VariantProps<typeof dot> & { readonly label?: string; readonly className?: string }) {
  return label === undefined ? (
    <span aria-hidden className={cn(dot({ tone }), className)} />
  ) : (
    <span role="img" aria-label={label} className={cn(dot({ tone }), className)} />
  );
}
