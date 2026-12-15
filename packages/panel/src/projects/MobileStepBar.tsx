import { useLayoutEffect, useRef } from "react";

import { cn } from "../ui/cn.ts";

/**
 * Three steps at a time on a phone: a native scroller that keeps the current step in the middle,
 * so `A → [B C D] → E`. The first and last steps sit at the edge, the scroller can't go further.
 * Every step stays in the list, so a swipe, a tap or Tab reaches the ones out of view.
 */
export function MobileStepBar({
  steps,
  current,
  reachable,
  onPick,
}: {
  readonly steps: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly current: number;
  readonly reachable: number;
  readonly onPick: (step: number) => void;
}) {
  const track = useRef<HTMLOListElement>(null);
  const placed = useRef(false);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- brings the current step to the middle of the scroller before paint, without scrolling the page.
  useLayoutEffect(() => {
    const element = track.current;
    const step = element?.children[current];
    if (element === null || !(step instanceof HTMLElement)) return;
    element.scrollTo({
      left: step.offsetLeft - (element.clientWidth - step.offsetWidth) / 2,
      // Lands at once on the first render; later moves follow `motion-safe:scroll-smooth`.
      behavior: placed.current ? "auto" : "instant",
    });
    placed.current = true;
  }, [current]);
  return (
    <nav aria-label="Steps" className="border-b px-2">
      <ol
        ref={track}
        className="relative no-scrollbar flex snap-x snap-mandatory overflow-x-auto overscroll-x-contain motion-safe:scroll-smooth"
      >
        {steps.map((step, index) => (
          <li key={step.id} className="flex min-w-0 shrink-0 basis-1/3 snap-start">
            <button
              type="button"
              disabled={index > reachable || index === current}
              aria-current={index === current ? "step" : undefined}
              onClick={() => onPick(index)}
              // Chromium leaves a step tabbed to out of view hidden in this scroller, so reveal it.
              onFocus={(event) =>
                event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })
              }
              className={cn(
                "relative min-h-11 w-full min-w-0 px-1 text-sm font-medium focus-ring-inset",
                index === current
                  ? "text-foreground after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:bg-brand"
                  : "text-muted-foreground enabled:active:bg-accent disabled:opacity-60",
              )}
            >
              <span className="block truncate">{step.title}</span>
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}
