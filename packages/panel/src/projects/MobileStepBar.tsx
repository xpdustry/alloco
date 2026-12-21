import { useLayoutEffect, useRef } from "react";

import { cn } from "../ui/cn.ts";
import { useScrollEdges } from "../ui/scrollEdges.ts";
import { StripEdges } from "../ui/SectionNav.tsx";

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
  const { beyond, watch, onScroll } = useScrollEdges("x");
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
    <nav aria-label="Steps" className="relative border-b px-3">
      <ol
        ref={(list) => {
          track.current = list;
          return watch(list);
        }}
        onScroll={onScroll}
        className="relative no-scrollbar flex h-(--screen-nav) snap-x snap-mandatory items-center overflow-x-auto overscroll-x-contain motion-safe:scroll-smooth"
      >
        {steps.map((step, index) => (
          <li key={step.id} className="flex min-w-0 shrink-0 basis-1/3 snap-start px-0.75">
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
                "touch-target h-9 w-full min-w-0 rounded-full border px-2 text-sm font-medium focus-ring-inset",
                index === current
                  ? "border-brand/35 bg-brand/14 text-brand"
                  : "text-muted-foreground enabled:active:bg-accent disabled:opacity-60",
              )}
            >
              <span className="block truncate">{step.title}</span>
            </button>
          </li>
        ))}
      </ol>
      <StripEdges beyond={beyond} />
    </nav>
  );
}
