import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Card } from "../../ui/Card.ts";
import { type Count, CountBadge } from "../../ui/Group.ts";
import { Icon, type IconName } from "../../ui/Icons.ts";

export const TitledGroup = <
  M,
  const C extends View.Children<M>,
  const D extends string | View.Children<M> = [],
  const T extends View.Children<M> = [],
  const A extends View.Children<M> = [],
  const S extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly id: string;
    readonly icon: IconName;
    readonly title: string;
    readonly count?: string | Count | undefined;
    readonly description?: D;
    readonly toolbar?: T;
    readonly actions?: A;
    readonly children: C;
    /** The dialogs its rows open. */
    readonly dialogs?: S;
  },
) =>
  h.section
    .class("@container/group flex min-w-0 scroll-mt-screen flex-col gap-3")
    .attrs({ "data-slot": "group", "aria-labelledby": options.id })
    .children(
      h.div
        .class("flex min-w-0 flex-wrap items-center gap-2")
        .attr("data-slot", "group-head")
        .children(
          h.span
            .class(
              "mr-1 grid size-8 shrink-0 place-items-center rounded-lg tile-ink [&_svg]:size-4.5",
              options.description !== undefined && "mt-1 self-start",
            )
            .attrs({ "data-slot": "tile", "aria-hidden": "true" })
            .children(Icon(h, options.icon)),
          h.div
            .class(
              "mr-auto flex min-w-0 flex-1 flex-col gap-0.5",
              options.description === undefined ? "basis-auto" : "basis-28 pr-2",
            )
            .children(
              h.h2
                .class(
                  "flex min-w-0 items-center gap-2 font-heading text-base leading-6 font-semibold wrap-anywhere outline-none",
                )
                .id(options.id)
                .children(
                  options.title,
                  options.count === undefined ? null : CountBadge(h, options.count),
                ),
              options.description === undefined
                ? null
                : h.div
                    .class("text-xs text-pretty text-muted-foreground")
                    .children(options.description),
            ),
          options.toolbar === undefined
            ? null
            : h.div
                .class(
                  "order-last flex min-w-0 basis-full items-center gap-2 @3xl/group:order-none @3xl/group:basis-auto",
                )
                .attr("data-slot", "group-toolbar")
                .children(options.toolbar),
          options.actions === undefined
            ? null
            : h.div
                .class("ml-auto flex min-w-0 flex-wrap items-center gap-2 empty:hidden")
                .children(options.actions),
        ),
      Card(h).children(options.children),
      options.dialogs === undefined ? null : h.div.class("contents").children(options.dialogs),
    );
