import { ChevronRight } from "lucide-react";
import { type ReactNode, useRef } from "react";

import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";

export const TEXT = "min-w-0 py-1.5 text-sm leading-5 pointer-coarse:py-3";
export const ROW =
  "flex min-h-8 w-full cursor-pointer items-stretch gap-1 rounded-md pr-2 text-left focus-ring-inset hover:bg-muted/50 pointer-coarse:min-h-11";
/** A section's heading stays in reach at the top while its people scroll by. */
export const STICKY =
  "sticky top-0 z-10 bg-card text-sm font-normal max-md:rounded-none max-md:in-[[data-panel-page]]:bg-background";

const headcount = (count: number) => `${count} ${count === 1 ? "person" : "people"}`;

export function Twist({ open }: { readonly open: boolean }) {
  return (
    <ChevronRight
      aria-hidden
      className={cn(
        "size-4 shrink-0 text-muted-foreground motion-safe:transition-transform",
        open && "rotate-90",
      )}
    />
  );
}

/** How many people a section has, or while a filter is on, how many of them it keeps. */
export function SectionCount({
  kept,
  total,
  filtering,
}: {
  readonly kept: number;
  readonly total: number;
  readonly filtering: boolean;
}) {
  return (
    <span className="flex shrink-0 items-center text-xs text-muted-foreground tabular-nums">
      {filtering ? `${kept} of ${total}` : total}
    </span>
  );
}

/** A section of people under a heading that sticks, counts them, and folds them from anywhere. */
export function FoldSection({
  id,
  label,
  kept,
  total,
  filtering,
  open,
  onFold,
  beside,
  className,
  children,
}: {
  /** Names the heading's row among the list's, for whoever moves focus between them. */
  readonly id: string;
  readonly label: string;
  readonly kept: number;
  readonly total: number;
  readonly filtering: boolean;
  readonly open: boolean;
  readonly onFold: () => void;
  /** Said after the label, in the heading. */
  readonly beside?: ReactNode;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <Disclosure.Root
      open={open}
      onOpenChange={() => {
        onFold();
        // Shut from a heading stuck at the top of a long list, it comes back to where it now lies.
        if (open) {
          requestAnimationFrame(() => heading.current?.scrollIntoView({ block: "nearest" }));
        }
      }}
    >
      <h3 ref={heading} className={cn(STICKY, className)}>
        <Disclosure.Trigger
          data-row={id}
          aria-label={`${label}, ${headcount(kept)}`}
          className={ROW}
        >
          <span className="flex w-6 shrink-0 items-center justify-center">
            <Twist open={open} />
          </span>
          <span className={cn(TEXT, "flex flex-1 flex-wrap items-baseline gap-x-2")}>
            <span className="font-medium wrap-anywhere">{label}</span>
            {beside}
          </span>
          <SectionCount kept={kept} total={total} filtering={filtering} />
        </Disclosure.Trigger>
      </h3>
      <Disclosure.Panel>{children}</Disclosure.Panel>
    </Disclosure.Root>
  );
}
