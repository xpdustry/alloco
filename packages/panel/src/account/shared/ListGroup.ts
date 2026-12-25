import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Card } from "../../ui/Card.ts";
import { type Counted, ListCount } from "../../ui/ListCount.ts";

export const ListGroup = <
  M,
  const T extends View.Children<M>,
  const A extends View.Children<M>,
  const C extends View.Children<M>,
>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly count: Counted | null;
    readonly toolbar: T;
    readonly actions: A;
    readonly children: C;
  },
) =>
  h.section
    .class("@container/group flex min-w-0 flex-col gap-3")
    .attrs({ "data-slot": "group", "aria-label": options.label })
    .children(
      h.div
        .class("flex min-w-0 flex-wrap items-center gap-2")
        .attr("data-slot", "group-head")
        .children(
          h.div
            .class("mr-auto flex min-h-8 items-center pointer-coarse:min-h-9")
            .children(options.count === null ? null : ListCount(h, options.count)),
          h.div
            .class("ml-auto flex min-w-0 flex-wrap items-center gap-2")
            .children(options.actions),
          h.div
            .class(
              "order-last flex min-w-0 basis-full items-center gap-2 *:data-quick-filter:min-w-0 *:data-quick-filter:flex-1",
            )
            .attr("data-slot", "group-toolbar")
            .children(options.toolbar),
        ),
      Card(h).children(options.children),
    );
