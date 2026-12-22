import { Bell, CircleCheck } from "lucide-react";
import { type ComponentProps, useState } from "react";

import { BottomSheet, SheetBody, usePhoneSheet } from "../ui/BottomSheet.tsx";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ROUND } from "../ui/ScreenHeader.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { AlertList } from "./AlertList.tsx";
import { unseen, urgent, urgentKey } from "./faults.ts";
import { type FaultsRead, useFaults } from "./useFaults.ts";

function AllClear() {
  return (
    <div className="flex items-center gap-2.5 px-3 py-3.5">
      <span className="flex size-8 items-center justify-center rounded-md bg-success/15 text-success-foreground">
        <CircleCheck className="size-4" />
      </span>
      <div>
        <p className="text-sm">All clear</p>
        <p className="text-xs text-muted-foreground">No active faults.</p>
      </div>
    </div>
  );
}

function Body({
  org,
  read,
  onNavigate,
}: {
  readonly org: string;
  readonly read: FaultsRead;
  readonly onNavigate: () => void;
}) {
  const { faults, pending, failure } = read;
  return (
    <>
      {failure === null ? null : (
        <ProblemBanner
          raised={false}
          className="m-3"
          error={failure.error}
          title="Could not load all alerts"
          onRetry={failure.retry}
        />
      )}
      {faults.length > 0 ? (
        <AlertList org={org} faults={faults} onNavigate={onNavigate} />
      ) : pending ? (
        <div className="grid place-items-center p-6">
          <Spinner />
        </div>
      ) : failure === null ? (
        <AllClear />
      ) : null}
    </>
  );
}

/** The orange count of faults nobody has acknowledged yet. */
function Count({ count, className }: { readonly count: number; readonly className?: string }) {
  return (
    <span
      className={cn(
        "inline-grid h-4.5 min-w-4.5 place-items-center rounded-full bg-attention px-1.5 text-2xs leading-none font-semibold text-attention-foreground tabular-nums",
        className,
      )}
    >
      {count}
    </span>
  );
}

/**
 * The alerts button of the desktop's bar and of a phone's Fleet header (`round`): an orange count of
 * unacknowledged faults, pulsing while a halted server waits for someone, and their list.
 */
export function AlertsBell({
  org,
  round = false,
}: {
  readonly org: string;
  readonly round?: boolean;
}) {
  const read = useFaults(org);
  const [open, setOpen] = useState(false);
  const count = unseen(read.faults);
  const pulsing = urgent(read.faults);
  const pingKey = urgentKey(read.faults);
  const label = count === 0 ? "Alerts" : `${count} active alert${count === 1 ? "" : "s"}`;
  const { phone } = usePhoneSheet(open);
  const list = <Body org={org} read={read} onNavigate={() => setOpen(false)} />;
  const bell = (props: ComponentProps<typeof Button>) => (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      data-urgent={pulsing || undefined}
      {...props}
      className={cn("relative aria-expanded:bg-accent", round && ROUND)}
    >
      <Bell />
      {count > 0 ? (
        <span aria-hidden className="absolute -top-1 -right-1.5 grid">
          {pulsing ? (
            <span
              key={pingKey}
              className="col-start-1 row-start-1 animate-alert-ping rounded-full bg-attention/70 motion-reduce:hidden"
            />
          ) : null}
          <Count count={count} className="col-start-1 row-start-1 ring-2 ring-background" />
        </span>
      ) : null}
    </Button>
  );
  if (phone)
    return (
      <>
        {bell({ onClick: () => setOpen(true), "aria-haspopup": "dialog", "aria-expanded": open })}
        <BottomSheet title="Alerts" open={open} onClose={() => setOpen(false)}>
          <SheetBody footerless>
            <div className="-mx-4 border-t">{list}</div>
          </SheetBody>
        </BottomSheet>
      </>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger render={<PopoverTrigger render={bell({})} />} />
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-100">
        <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2.5">
          <PopoverTitle className="text-sm font-semibold">Alerts</PopoverTitle>
          {count > 0 ? <Count count={count} /> : null}
        </div>
        <div className="min-h-0 overflow-y-auto">{list}</div>
      </PopoverContent>
    </Popover>
  );
}
