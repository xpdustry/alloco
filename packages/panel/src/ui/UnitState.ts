import type { Catalog } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { isRunning, viewOf } from "../server/unitView.ts";
import { Badge, StatusDot, type Tone } from "./Badge.ts";
import { Uptime } from "./clock.ts";
import { cn } from "./cn.ts";
import { Icon } from "./Icons.ts";

const BADGES = {
  ok: "success",
  busy: "info",
  idle: "outline",
  danger: "destructive",
  warn: "warning",
} as const satisfies Record<Tone, Parameters<typeof Badge>[1]["variant"]>;

/** How long a running server has been up, after a rule. */
const UpFor = <M>(h: Html.H<M>, unit: Catalog.Unit) =>
  isRunning(unit) && unit.runtime.startedAt !== null
    ? [
        h.span
          .class("mx-0.5 h-2.5 border-l border-current/30")
          .attrs({ "aria-hidden": "true", "data-uptime": "" }),
        h.span
          .class("contents")
          .attr("data-uptime", "")
          .children(Uptime(h, { key: "uptime", props: { since: unit.runtime.startedAt } })),
      ]
    : [];

interface StateOptions {
  readonly uptime?: boolean;
}

export const StateBadge = <M>(
  h: Html.H<M>,
  unit: Catalog.Unit,
  { uptime = false }: StateOptions = {},
) => {
  const view = viewOf(unit);
  return Badge(h, { variant: BADGES[view.tone] }).children(
    Icon(
      h,
      view.icon,
      cn(
        "size-3",
        view.icon === "loader" && "animate-busy-spin motion-reduce:animate-none",
        isRunning(unit) && "fill-current",
      ),
    ),
    h.span(view.label),
    uptime ? UpFor(h, unit) : null,
  );
};

const PILLS: Readonly<Record<Tone, string>> = {
  ok: "bg-success/12 text-success-foreground",
  busy: "bg-info/12 text-info-foreground",
  warn: "bg-warning/12 text-warning-foreground",
  danger: "bg-destructive/15 text-destructive-foreground",
  idle: "bg-muted text-muted-foreground",
};

export const StatePill = <M>(
  h: Html.H<M>,
  unit: Catalog.Unit | Catalog.FleetUnit,
  { uptime = false }: StateOptions = {},
) => {
  const view = viewOf(unit);
  return h.span
    .class(
      "inline-flex max-w-full shrink-0 items-center gap-1 rounded-full px-1.5 py-0 text-2xs leading-4 font-medium whitespace-nowrap",
      PILLS[view.tone],
    )
    .attr("data-slot", "state-pill")
    .children(
      StatusDot(h, view.tone, "size-1.5"),
      h.span(view.label),
      uptime && "config" in unit ? UpFor(h, unit) : null,
    );
};
