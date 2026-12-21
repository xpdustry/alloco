import { Funnel } from "lucide-react";

import { cn } from "../ui/cn.ts";
import { Menu } from "../ui/Menu.tsx";
import { ATTENTION, STATE_FILTERS, type StateFilter } from "./fleetFilter.ts";

export function StateMenu({
  state,
  onStateChange,
}: {
  readonly state: StateFilter | null;
  readonly onStateChange: (state: StateFilter | null) => void;
}) {
  return (
    <Menu
      label={`Filter by state: ${state?.label ?? "All states"}`}
      align="end"
      // A raw menu trigger, not a Button, so it carries its own touch height.
      className={cn(
        "touch-target inline-flex h-8 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-full border bg-card text-xs font-medium transition-colors pointer-coarse:h-11 pointer-coarse:min-w-11 desk:rounded-lg desk:px-2.5 desk:text-sm [&_svg]:size-4 desk:[&_svg]:size-3.5",
        state === null
          ? "text-muted-foreground desk:border-input desk:bg-input/30 desk:hover:bg-input/50 desk:hover:text-foreground"
          : "border-brand/40 px-3 text-brand desk:bg-brand/10 desk:hover:bg-brand/15",
      )}
      trigger={
        <>
          <Funnel aria-hidden />
          <span
            className={cn(
              state === null && "hidden desk:inline",
              state === ATTENTION && "max-[23rem]:hidden",
            )}
          >
            {state?.label ?? "All states"}
          </span>
        </>
      }
      entries={[null, ...STATE_FILTERS].map((each) => ({
        key: each?.label ?? "all",
        label: each?.label ?? "All states",
        current: each === state,
        onSelect: () => onStateChange(each),
      }))}
    />
  );
}
