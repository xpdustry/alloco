import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, type View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Collapsible } from "effect/ui/kit";

import { unfoldArrivals } from "../browser/unfold.ts";
import { cn } from "./cn.ts";
import { Icon } from "./Icons.ts";

export const UnfoldArrivals = Mount.makeStream(
  "UnfoldArrivals",
  { args: { as: Schema.Literals(["fold", "fields", "rows"]) } },
  (node: HTMLElement, { as }) =>
    Stream.unwrap(
      Effect.as(
        Effect.acquireRelease(
          Effect.sync(() => unfoldArrivals(node, as)),
          (detach) => Effect.sync(() => detach?.()),
        ),
        Stream.never,
      ),
    ),
);

export const FoldGlyph = <M>(h: Html.H<M>, className?: string) =>
  Icon(
    h,
    "chevronDown",
    cn(
      "text-muted-foreground duration-200 ease-panel group-data-[panel-open]:rotate-180 motion-safe:transition-transform",
      className,
    ),
  );

export const Disclosure = <M, const S extends View.Children<M>, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly onToggle: (open: boolean) => M;
    readonly summary: S;
    readonly children: C;
    readonly className?: string;
  },
) =>
  Collapsible(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: {
      Toggled: ({ open }) => options.onToggle(open),
      Settled: () => undefined,
    },
    view: (fold) =>
      fold.root(h.div.class("flex flex-col")).children(
        fold
          .trigger(
            h.button.class(
              "group flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left text-sm font-medium focus-ring-inset hover:bg-muted/50",
            ),
          )
          .children(h.span.class("min-w-0 flex-1").children(options.summary), FoldGlyph(h)),
        fold.panel(h.div.attr("data-slot", "disclosure-panel"))?.children(
          h.div(
            h.div
              .class(cn("flow-root", options.className))
              .attr("data-slot", "fold")
              .onMount(UnfoldArrivals({ as: "fold" }))
              .children(options.children),
          ),
        ),
      ),
  });
