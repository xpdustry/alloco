import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";
import { Hint } from "./Hint.ts";
import { Icon } from "./Icons.ts";

const VIEWS = {
  cards: { title: "Card view", icon: "cards" },
  list: { title: "List view", icon: "list" },
  table: { title: "Table view", icon: "list" },
} as const;

export const ViewPicker = <M, const V extends keyof typeof VIEWS>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly views: ReadonlyArray<V>;
    readonly value: NoInfer<V>;
    readonly onPick: (view: V) => M;
    readonly className?: string;
  },
) =>
  h.div
    .class(
      cn(
        "flex shrink-0 items-center gap-0.5 rounded-lg border bg-card p-0.5 pointer-coarse:gap-2 pointer-coarse:p-0.75",
        options.className,
      ),
    )
    .attrs({ role: "group", "aria-label": options.label })
    .children(
      options.views.map((view) =>
        Hint(h, {
          key: view,
          props: {
            text: VIEWS[view].title,
            label: VIEWS[view].title,
            look: "touch-target relative inline-flex h-6.5 w-7 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/35 aria-pressed:bg-muted aria-pressed:text-foreground pointer-coarse:w-9",
            attrs: { "aria-pressed": `${options.value === view}`, "data-slot": "button" },
          },
          onEmit: { Pressed: () => options.onPick(view) },
          slots: { content: [Icon(h, VIEWS[view].icon)] },
        }),
      ),
    );
