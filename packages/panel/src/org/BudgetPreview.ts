import { Bytes, type Runtime } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { Badge } from "../ui/Badge.ts";
import { cores } from "../ui/format.ts";

type Usage = Pick<Runtime.OrganisationUsage, "held" | "free">;

export interface BudgetDelta {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
}

const AXES = [
  {
    word: "CPU",
    change: (delta: BudgetDelta) => delta.cpuMillis,
    held: ({ held }: Usage) => held.cpuMillis,
    free: ({ free }: Usage) => free.cpuMillis,
    shown: (millis: number) => cores(millis / 1000),
  },
  {
    word: "Memory",
    change: (delta: BudgetDelta) => delta.memoryBytes,
    held: ({ held }: Usage) => held.memoryMiB * Bytes.MiB,
    free: ({ free }: Usage) => free.memoryBytes,
    shown: Bytes.format,
  },
  {
    word: "Disk",
    change: (delta: BudgetDelta) => delta.diskBytes,
    held: ({ held }: Usage) => held.diskMiB * Bytes.MiB,
    free: ({ free }: Usage) => free.diskBytes,
    shown: Bytes.format,
  },
] as const;

const OPEN_ROOM = 1.5;

const percent = (share: number) => `${Math.max(0, Math.min(1, share)) * 100}%`;

const allocationOf = (change: number, heldNow: number, free: number | null) => {
  const added = Math.max(0, change);
  const freed = Math.min(heldNow, Math.max(0, -change));
  const budget = free === null ? null : heldNow + free;
  const fits = free === null ? added : Math.min(added, Math.max(0, free));
  const most = heldNow + added;
  return {
    budget,
    held: heldNow - freed,
    freed,
    fits,
    over: added - fits,
    total: most - freed,
    scale: budget === null ? Math.max(most * OPEN_ROOM, 1) : Math.max(budget, most, 1),
  };
};

const signed = (change: number, shown: (value: number) => string) =>
  `${change > 0 ? "+" : "-"}${shown(Math.abs(change))}`;

/** What a change takes from the organisation's budget or gives back, or null when it does neither. */
export const BudgetPreview = <M>(
  h: Html.H<M>,
  options: { readonly usage: Usage | null; readonly delta: BudgetDelta },
) => {
  const { usage, delta } = options;
  const rows = AXES.filter(({ change }) => change(delta) !== 0).map((axis) => {
    const change = axis.change(delta);
    return {
      axis,
      change,
      allocation: usage === null ? null : allocationOf(change, axis.held(usage), axis.free(usage)),
    };
  });
  if (rows.length === 0) return null;
  return h.div.class("flex flex-col gap-2.5").children(
    rows.map(({ axis: { word, shown }, change, allocation }) =>
      h.div
        .key(word)
        .class("flex flex-col gap-1 text-sm")
        .children(
          h.div.class("flex items-center gap-3").children(
            h.span.class("w-16 shrink-0 text-muted-foreground").children(word),
            allocation === null
              ? h.span.class("flex-1")
              : h.div
                  .class(
                    "flex h-2.5 w-full overflow-hidden rounded-full bg-muted/50 ring-1 ring-inset",
                    allocation.over > 0 ? "ring-destructive/60" : "ring-foreground/10",
                  )
                  .attr("aria-hidden", "true")
                  .children(
                    h.div
                      .class("h-full shrink-0 bg-muted-foreground/50")
                      .style({ width: percent(allocation.held / allocation.scale) }),
                    h.div
                      .class("h-full shrink-0 bg-success")
                      .style({ width: percent(allocation.fits / allocation.scale) }),
                    h.div
                      .class("h-full shrink-0 bg-destructive")
                      .style({ width: percent(allocation.over / allocation.scale) }),
                    h.div
                      .class("h-full shrink-0 bg-hatch")
                      .style({ width: percent(allocation.freed / allocation.scale) }),
                    allocation.budget === null
                      ? h.div.class(
                          "h-full flex-1 bg-linear-to-r from-transparent to-muted-foreground/15",
                        )
                      : null,
                  ),
            h.span.class("w-20 shrink-0 text-right tabular-nums").children(signed(change, shown)),
          ),
          allocation === null
            ? null
            : h.span
                .class("pl-19 text-xs text-muted-foreground tabular-nums")
                .children(
                  `New total: ${shown(allocation.total)}${allocation.budget === null ? " (no limit)" : ` / ${shown(allocation.budget)}`}`,
                ),
        ),
    ),
    rows.some(({ allocation }) => (allocation?.over ?? 0) > 0)
      ? h.div
          .key("over")
          .class("self-start")
          .children(Badge(h, { variant: "destructive" }).children("Over budget"))
      : null,
  );
};
