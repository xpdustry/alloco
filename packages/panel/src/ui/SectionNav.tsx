import { useEffect, useEffectEvent, useLayoutEffect, useRef, type ReactNode } from "react";

import { Link, opensElsewhere } from "../navigation/Link.tsx";
import { cn } from "./cn.ts";
import { Icon } from "./Icons.tsx";
import { observeScrollArea, useScrollEdges } from "./scrollEdges.ts";

export interface Section<Id extends string = string> {
  readonly id: Id;
  readonly label: ReactNode;
  readonly to: string;
}

const CUE =
  "pointer-events-none absolute top-0 bottom-px z-10 flex w-10 items-center from-background from-60% to-transparent text-muted-foreground phone:w-16 phone:from-20% phone:[&_svg]:hidden";

/** Fades the edge a strip goes on past, inside the strip's own `relative` box. */
export function StripEdges({
  beyond,
}: {
  readonly beyond: { readonly start: boolean; readonly end: boolean };
}) {
  return (
    <>
      {beyond.start ? (
        <span aria-hidden className={cn(CUE, "left-0 justify-start bg-linear-to-r")}>
          <Icon name="chevronLeft" className="size-4" />
        </span>
      ) : null}
      {beyond.end ? (
        <span aria-hidden className={cn(CUE, "right-0 justify-end bg-linear-to-l")}>
          <Icon name="chevronRight" className="size-4" />
        </span>
      ) : null}
    </>
  );
}

/** Scrolls the strip, never the page, until its `at`th link sits in the middle. */
const centre = (strip: HTMLElement | null, at: number, behavior: ScrollBehavior) => {
  const link = strip?.children[at];
  if (!strip || !(link instanceof HTMLElement)) return;
  strip.scrollTo({ left: link.offsetLeft - (strip.clientWidth - link.offsetWidth) / 2, behavior });
};

/**
 * A screen's sections, the same on every screen: underlined tabs on the desktop, chips that scroll
 * sideways on a phone. They are links that replace, since a section is not a place of its own in
 * history. Every section starts at the same place under them, so leave its spacing to this rather
 * than pulling one up. A control in `aside` never makes the row taller; a phone leaves it to the page.
 */
export function SectionNav<Id extends string>({
  label,
  items,
  value,
  onSelect,
  aside,
}: {
  readonly label: string;
  readonly items: ReadonlyArray<Section<Id>>;
  readonly value: Id;
  /** Switches in place instead of following the link, for a page that keeps a draft across sections. */
  readonly onSelect?: (id: Id) => void;
  readonly aside?: ReactNode;
}) {
  const { beyond, watch, onScroll } = useScrollEdges("x");
  const strip = useRef<HTMLDivElement>(null);
  const at = items.findIndex((item) => item.id === value);
  const placed = useRef(false);
  const moved = useRef(false);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- brings the current section into the strip's view before paint, without scrolling the page.
  useLayoutEffect(() => {
    // Lands at once on the first render; later moves follow `motion-safe:scroll-smooth`.
    centre(strip.current, at, placed.current ? "auto" : "instant");
    placed.current = true;
    moved.current = false;
  }, [at]);
  const resized = useEffectEvent(() => {
    if (!moved.current) centre(strip.current, at, "instant");
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keeps it there as the title beside the strip loads and takes room, until someone scrolls the strip.
  useEffect(() => {
    const track = strip.current;
    return track === null ? undefined : observeScrollArea(track, resized);
  }, []);
  const taken = () => {
    moved.current = true;
  };
  return (
    <div
      data-section-nav=""
      className="page-tabs flex min-w-0 shrink-0 items-center gap-2 phone:flex-1"
    >
      <nav aria-label={label} className="relative min-w-0 flex-1">
        <div
          ref={(box) => {
            strip.current = box;
            return watch(box);
          }}
          onScroll={onScroll}
          onTouchMove={taken}
          onWheel={taken}
          className="relative no-scrollbar flex overflow-x-auto overflow-y-hidden overscroll-x-contain motion-safe:scroll-smooth phone:h-(--screen-nav) phone:items-center phone:gap-1.5 phone:px-3 desk:gap-1 desk:rule-below"
        >
          {items.map((item) => {
            const current = item.id === value;
            return (
              <Link
                key={item.id}
                to={item.to}
                data-section={item.id}
                replace
                aria-current={current ? "page" : undefined}
                onClick={(event) => {
                  if (onSelect === undefined || opensElsewhere(event)) return;
                  event.preventDefault();
                  onSelect(item.id);
                }}
                className={cn(
                  "inline-flex section-link shrink-0 items-center gap-1.5 text-sm font-medium whitespace-nowrap text-muted-foreground focus-ring-inset transition-colors hover:text-foreground",
                  "phone:touch-target phone:rounded-full phone:border phone:px-3.5 phone:active:bg-accent",
                  "phone:aria-[current=page]:border-brand/35 phone:aria-[current=page]:bg-brand/14 phone:aria-[current=page]:text-brand",
                  "desk:relative desk:rounded-md desk:px-2 desk:aria-[current=page]:text-foreground",
                  "after:h-0.5 phone:after:hidden desk:after:absolute desk:after:inset-x-0 desk:after:bottom-0 desk:after:bg-brand desk:after:opacity-0 desk:after:transition-opacity desk:aria-[current=page]:after:opacity-100",
                )}
              >
                {item.label}
              </Link>
            );
          })}
        </div>
        <StripEdges beyond={beyond} />
      </nav>
      {aside}
    </div>
  );
}
