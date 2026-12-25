import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Collapsible } from "effect/ui/kit";

import { cn } from "./cn.ts";
import { UnfoldArrivals } from "./Disclosure.ts";
import { Icon } from "./Icons.ts";

const BAND = "sticky top-screen z-10 bg-card text-sm font-normal";
const ROW =
  "flex min-h-10 w-full items-center gap-2 bg-muted/40 px-4 py-2 text-left pointer-coarse:min-h-11";

const countLabel = (kept: number, total: number) =>
  kept === total ? `${total}` : `${kept} of ${total}`;

const Count = <M>(h: Html.H<M>, kept: number, total: number) =>
  h.span
    .class("shrink-0 text-xs text-muted-foreground tabular-nums")
    .children(countLabel(kept, total));

const Label = <M, const C extends View.Children<M>>(h: Html.H<M>, label: string, beside: C) =>
  h.span
    .class("flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2")
    .children(h.span.class("font-semibold wrap-anywhere").children(label), beside);

export const SectionBand = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly kept: number;
    readonly total: number;
    readonly amongFolds?: boolean;
    readonly text: string | null;
  },
) => [
  h.h3
    .key("heading")
    .class(BAND)
    .children(
      h.span
        .class(ROW)
        .children(
          Label(h, options.label, []),
          Count(h, options.kept, options.total),
          options.amongFolds === true
            ? h.span.class("w-4 shrink-0").attr("aria-hidden", "true")
            : null,
        ),
    ),
  options.text === null
    ? null
    : h.p
        .key("text")
        .class("border-t border-border/60 px-4 py-2.5 text-xs text-pretty text-muted-foreground")
        .children(options.text),
];

export const FoldSection = <M, const B extends View.Children<M>, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly unit: readonly [one: string, many: string];
    readonly kept: number;
    readonly total: number;
    readonly open: boolean;
    readonly onToggle: (open: boolean) => M;
    readonly beside: B;
    readonly children: C;
  },
) => {
  const { label, unit, kept, total } = options;
  return Collapsible(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: { Toggled: ({ open }) => options.onToggle(open), Settled: () => undefined },
    view: (fold) =>
      fold.root(h.div.class("not-first:border-t")).children(
        h.h3.class(BAND, "scroll-mt-screen").children(
          fold
            .trigger(
              h.button.class(cn(ROW, "group focus-ring-inset transition-colors hover:bg-muted/70")),
            )
            .attr("aria-label", `${label}, ${kept} ${kept === 1 ? unit[0] : unit[1]}`)
            .children(
              Label(h, label, options.beside),
              Count(h, kept, total),
              Icon(
                h,
                "chevronDown",
                "text-muted-foreground duration-200 ease-panel group-data-[panel-open]:rotate-180 motion-safe:transition-transform",
              ),
            ),
        ),
        fold
          .panel(h.div.attr("data-slot", "disclosure-panel"))
          ?.children(
            h.div(
              h.div
                .class("flow-root border-t border-border/60")
                .attr("data-slot", "fold")
                .onMount(UnfoldArrivals())
                .children(options.children),
            ),
          ),
      ),
  });
};
