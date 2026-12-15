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
      className={cn(
        "touch-target inline-flex h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-full border bg-card text-xs font-medium transition-colors md:h-8 md:rounded-lg md:px-2.5 md:text-sm [&_svg]:size-4 md:[&_svg]:size-3.5",
        state === null
          ? "text-muted-foreground md:border-input md:bg-input/30 md:hover:bg-input/50 md:hover:text-foreground"
          : "border-brand/40 px-3 text-brand md:bg-brand/10 md:hover:bg-brand/15",
      )}
      trigger={
        <>
          <Funnel aria-hidden />
          <span
            className={cn(
              state === null && "hidden md:inline",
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
