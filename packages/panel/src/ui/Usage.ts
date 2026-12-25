import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";

const HATCH =
  "repeating-linear-gradient(135deg, color-mix(in oklab, var(--muted-foreground) 30%, transparent) 0 1px, transparent 1px 4px)";

const barTone = (part: number, quiet: boolean) => {
  if (part >= 0.9) return "bg-destructive";
  if (part >= 0.75) return "bg-warning";
  return quiet ? "bg-foreground/65" : "bg-success";
};

export const usageTone = (part: number) => {
  if (part >= 0.9) return "text-destructive-foreground";
  return part >= 0.75 ? "text-warning-foreground" : undefined;
};

export const percent = (part: number) => `${Math.round(part * 100)}%`;

export const cpuFigure = (cores: number) => `${Number(cores.toFixed(1))}`;

export const UsageBar = <M>(
  h: Html.H<M>,
  options: { readonly part: number; readonly quiet?: boolean; readonly className?: string },
) => {
  const { part, quiet = false } = options;
  const full = Number.isFinite(part) ? Math.min(1, Math.max(0, part)) : 0;
  return h.span
    .class(cn("relative block h-1.5 overflow-hidden rounded-full bg-muted/40", options.className))
    .style(quiet ? {} : { backgroundImage: HATCH })
    .attrs({ "data-usage-bar": "", "aria-hidden": "true" })
    .children(
      h.span
        .class("absolute inset-0 rounded-full transition-colors", barTone(part, quiet))
        .style({ transform: `translateX(${Math.round(full * 200) / 2 - 100}%)` }),
    );
};

export const UsageTotal = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly used: number;
    readonly held: number;
    readonly detail: string;
  },
) => {
  const { label, used, held, detail } = options;
  const part = held > 0 ? used / held : 0;
  return h.div
    .key(label)
    .class("flex min-w-0 flex-col gap-1 text-xs tabular-nums")
    .children(
      h.span
        .class("flex items-center justify-between gap-1")
        .children(
          h.span.class("text-muted-foreground").children(label),
          h.span
            .class("font-mono", usageTone(part) ?? "")
            .children(held > 0 ? percent(part) : "Off"),
        ),
      UsageBar(h, { part, quiet: true, className: "h-1 bg-foreground/15" }),
      held > 0 ? h.span.class("text-2xs text-muted-foreground").children(detail) : null,
    );
};
