import { useOrgUsageIfReadable } from "../api/catalog.ts";
import { Badge } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import {
  allocationOf,
  allocationWords,
  budgetAxes,
  signed,
  type Allocation,
  type BudgetDelta,
} from "./budgetPreview.ts";

const percent = (share: number) => `${Math.max(0, Math.min(1, share)) * 100}%`;

function AllocationBar({ allocation }: { readonly allocation: Allocation | null }) {
  if (allocation === null) {
    return (
      <span
        aria-hidden
        className="h-2.5 w-full animate-pulse rounded-full bg-muted/60 motion-reduce:animate-none"
      />
    );
  }
  const { scale, held, addedFit, addedOver, freed, over, open } = allocation;
  return (
    <div
      aria-hidden
      className={cn(
        "flex h-2.5 w-full overflow-hidden rounded-full bg-muted/50 ring-1 ring-foreground/10 ring-inset",
        over && "ring-destructive/60",
      )}
    >
      <div
        className="h-full shrink-0 bg-muted-foreground/50"
        style={{ width: percent(held / scale) }}
      />
      {addedFit > 0 ? (
        <div className="h-full shrink-0 bg-success" style={{ width: percent(addedFit / scale) }} />
      ) : null}
      {addedOver > 0 ? (
        <div
          className="h-full shrink-0 bg-destructive"
          style={{ width: percent(addedOver / scale) }}
        />
      ) : null}
      {freed > 0 ? (
        <div className="h-full shrink-0 bg-hatch" style={{ width: percent(freed / scale) }} />
      ) : null}
      {open ? (
        <div className="h-full flex-1 bg-linear-to-r from-transparent to-muted-foreground/15" />
      ) : null}
    </div>
  );
}

export function BudgetPreview({
  org,
  delta,
  className,
}: {
  readonly org: string;
  readonly delta: BudgetDelta;
  readonly className?: string;
}) {
  const { usage, unread } = useOrgUsageIfReadable(org);
  const axes = budgetAxes(delta);
  if (axes.length === 0) return null;
  if (unread) {
    return (
      <div className={cn("flex flex-wrap gap-x-6 gap-y-2 text-sm tabular-nums", className)}>
        {axes.map((axis) => (
          <span key={axis.resource}>
            {axis.word} {signed(axis)}
          </span>
        ))}
      </div>
    );
  }
  const allocations = axes.map((axis) => ({
    axis,
    allocation: usage === undefined ? null : allocationOf(axis, usage),
  }));
  return (
    <div className={cn("flex flex-col gap-2.5", className)}>
      {allocations.map(({ axis, allocation }) => (
        <div key={axis.resource} className="flex flex-col gap-1 text-sm">
          <div className="flex items-center gap-3">
            <span className="w-16 shrink-0 text-muted-foreground">{axis.word}</span>
            <AllocationBar allocation={allocation} />
            <span className="w-20 shrink-0 text-right tabular-nums">{signed(axis)}</span>
          </div>
          {allocation === null ? null : (
            <span className="pl-19 text-xs text-muted-foreground tabular-nums">
              {allocationWords(axis, allocation)}
            </span>
          )}
        </div>
      ))}
      {allocations.some(({ allocation }) => allocation?.over === true) ? (
        <div className="self-start">
          <Badge tone="danger">Over budget</Badge>
        </div>
      ) : null}
    </div>
  );
}
