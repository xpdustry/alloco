import type { Html } from "effect/ui/html";

import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { Menu } from "../ui/Menu.ts";
import { STATE_FILTERS, StateFilter, stateFilterOf } from "./fleetView.ts";

export const StateMenu = <M>(
  h: Html.H<M>,
  options: {
    readonly state: StateFilter;
    readonly iconOnly?: boolean;
    readonly onPick: (state: StateFilter) => M;
  },
) => {
  const { state, iconOnly = false, onPick } = options;
  const idle = state === "all";
  const { label } = STATE_FILTERS[state];
  return Menu(h, {
    key: "state",
    props: {
      label: `Filter by state: ${label}`,
      look: cn(
        "touch-target relative inline-flex h-8 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-lg border bg-card text-xs font-medium focus-ring transition-colors pointer-coarse:h-11 pointer-coarse:min-w-11 desk:px-2.5 desk:text-sm [&_svg]:size-4 desk:[&_svg]:size-3.5",
        idle
          ? "text-muted-foreground desk:border-input desk:bg-input/30 desk:hover:bg-input/50 desk:hover:text-foreground"
          : "border-brand/40 px-3 text-brand desk:bg-brand/10 desk:hover:bg-brand/15",
        iconOnly && "min-w-9 px-0 pointer-coarse:h-9 pointer-coarse:min-w-9",
      ),
      entries: StateFilter.literals.map((value) => ({
        value,
        label: STATE_FILTERS[value].label,
        current: value === state,
      })),
    },
    onEmit: { Picked: ({ value }) => onPick(stateFilterOf(value)) },
    slots: {
      trigger: [
        Icon(h, "funnel"),
        iconOnly
          ? null
          : h.span
              .class(
                cn(idle && "hidden desk:inline", state === "attention" && "max-[23rem]:hidden"),
              )
              .children(label),
      ],
      footer: [],
    },
  });
};
