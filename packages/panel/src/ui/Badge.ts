import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";

const VARIANTS = {
  secondary: "bg-secondary text-secondary-foreground",
  outline: "border-border bg-transparent dark:bg-input/32",
  success:
    "border-success/15 bg-success/10 text-success-foreground dark:border-success/25 dark:bg-success/15 dark:text-success",
  info: "border-info/15 bg-info/10 text-info-foreground dark:border-info/25 dark:bg-info/15 dark:text-info",
  warning:
    "border-warning/15 bg-warning/10 text-warning-foreground dark:border-warning/25 dark:bg-warning/15 dark:text-warning",
  destructive:
    "border-destructive/15 bg-destructive/10 text-destructive-foreground dark:border-destructive/25 dark:bg-destructive/15 dark:text-destructive",
  game: "border-tone-game/25 bg-tone-game/12 text-tone-game",
  web: "border-tone-web/25 bg-tone-web/12 text-tone-web",
  service: "border-tone-service/25 bg-tone-service/12 text-tone-service",
} as const;

const SIZES = {
  sm: "h-4.5 min-w-4.5 gap-1 px-1 py-0.25 text-[0.625rem] leading-none",
  default: "h-5 min-w-5 gap-1 px-1.25 py-0.5 text-xs",
} as const;

export const Badge = <M>(
  h: Html.H<M>,
  options: {
    readonly variant: keyof typeof VARIANTS;
    readonly size?: keyof typeof SIZES;
    readonly className?: string;
  },
) =>
  h.span
    .class(
      cn(
        "relative inline-flex w-fit shrink-0 items-center justify-center rounded-sm border border-transparent font-medium whitespace-nowrap [&_svg]:pointer-events-none [&_svg]:size-3 [&_svg]:shrink-0",
        VARIANTS[options.variant],
        SIZES[options.size ?? "default"],
        options.className,
      ),
    )
    .attr("data-slot", "badge");

const DOTS = {
  ok: "bg-success",
  busy: "animate-busy-pulse bg-info motion-reduce:animate-none",
  warn: "bg-warning",
  danger: "bg-destructive",
  idle: "bg-muted-foreground/50",
} as const;

export type Tone = keyof typeof DOTS;

export const StatusDot = <M>(h: Html.H<M>, tone: Tone, className?: string) =>
  h.span
    .class(cn("inline-block size-2 shrink-0 rounded-full", DOTS[tone], className))
    .attrs({ "data-health": tone, "aria-hidden": "true" });
