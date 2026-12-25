import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, type View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Icon } from "./Icons.ts";
import { Link } from "./Link.ts";

export interface Section {
  readonly id: string;
  readonly label: string;
  /** How many of them there are, or null while that loads. */
  readonly count?: number | null;
  readonly to: string;
  /** Marks a section with changes that are not saved. */
  readonly unsaved?: boolean;
}

const centre = (strip: HTMLElement, at: number, behavior: ScrollBehavior) => {
  const link = strip.children[at];
  if (!(link instanceof HTMLElement)) return;
  strip.scrollTo({ left: link.offsetLeft - (strip.clientWidth - link.offsetWidth) / 2, behavior });
};

/** Keeps the child at `at` in the middle of a strip, and marks the edges the strip goes on past. */
export const CentreSection = Mount.makeStream(
  "CentreSection",
  { args: { at: Schema.Finite } },
  (node: HTMLElement, { at }, changes) =>
    Stream.mergeAll(
      [
        Stream.fromEffectDrain(Effect.sync(() => centre(node, at, "instant"))),
        Stream.drain(
          Stream.tap(changes, (next) => Effect.sync(() => centre(node, next.at, "auto"))),
        ),
        edgesOf(node),
      ],
      { concurrency: "unbounded" },
    ),
);

/** Marks the edges the strip goes on past, for the fades beside it. */
const markEdges = (strip: HTMLElement) => {
  const read = () => {
    const nav = strip.parentElement;
    nav?.toggleAttribute("data-more-before", strip.scrollLeft > 1);
    nav?.toggleAttribute(
      "data-more-after",
      strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1,
    );
  };
  const observer = new ResizeObserver(read);
  observer.observe(strip);
  if (strip.firstElementChild !== null) observer.observe(strip.firstElementChild);
  strip.addEventListener("scroll", read, { passive: true });
  return () => {
    observer.disconnect();
    strip.removeEventListener("scroll", read);
  };
};

const edgesOf = (strip: HTMLElement) =>
  Stream.unwrap(
    Effect.as(
      Effect.acquireRelease(
        Effect.sync(() => markEdges(strip)),
        (detach) => Effect.sync(detach),
      ),
      Stream.never,
    ),
  );

const EDGE =
  "pointer-events-none absolute top-0 bottom-px z-10 hidden w-10 items-center from-background from-60% to-transparent text-muted-foreground phone:w-16 phone:from-20% phone:[&_svg]:hidden";

/** Fades at both ends of a strip, inside a `group/strip`. */
export const StripEdges = <M>(h: Html.H<M>) => [
  h.span
    .key("before")
    .class(EDGE, "left-0 justify-start bg-linear-to-r group-data-more-before/strip:flex")
    .attr("aria-hidden", "true")
    .children(Icon(h, "chevronLeft")),
  h.span
    .key("after")
    .class(EDGE, "right-0 justify-end bg-linear-to-l group-data-more-after/strip:flex")
    .attr("aria-hidden", "true")
    .children(Icon(h, "chevronRight")),
];

export const SectionNav = <M, const A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly items: ReadonlyArray<Section>;
    readonly value: string;
    /** Set when the screen keeps its draft in every section. */
    readonly keepsDraft?: boolean;
    /** A control at the end of the strip, no taller than its links. */
    readonly aside?: A;
  },
) =>
  h.div
    .class("page-tabs flex min-w-0 shrink-0 items-center gap-2 phone:flex-1")
    .attr("data-section-nav", "")
    .children(
      h.nav
        .class("group/strip relative min-w-0 flex-1")
        .attr("aria-label", options.label)
        .children(
          h.div
            .class(
              "relative no-scrollbar flex overflow-x-auto overflow-y-hidden overscroll-x-contain motion-safe:scroll-smooth phone:h-(--screen-nav) phone:items-center phone:gap-1.5 phone:px-3 desk:gap-1 desk:rule-below",
            )
            .onMount(
              CentreSection({ at: options.items.findIndex(({ id }) => id === options.value) }),
            )
            .children(
              options.items.map((item) =>
                Link(h, item.to, options.keepsDraft === true ? "section" : "replace")
                  .key(item.id)
                  .class(
                    "inline-flex section-link shrink-0 items-center gap-1.5 text-sm font-medium whitespace-nowrap text-muted-foreground focus-ring-inset transition-colors hover:text-foreground",
                    "phone:touch-target phone:rounded-full phone:border phone:px-3.5 phone:active:bg-accent",
                    "phone:aria-[current=page]:border-brand/35 phone:aria-[current=page]:bg-brand/14 phone:aria-[current=page]:text-brand",
                    "desk:relative desk:rounded-md desk:px-2 desk:aria-[current=page]:text-foreground",
                    "after:h-0.5 phone:after:hidden desk:after:absolute desk:after:inset-x-0 desk:after:bottom-0 desk:after:bg-brand desk:after:opacity-0 desk:after:transition-opacity desk:aria-[current=page]:after:opacity-100",
                  )
                  .attrs({
                    "data-section": item.id,
                    "aria-current": item.id === options.value ? "page" : undefined,
                  })
                  .children(
                    item.label,
                    item.unsaved === true
                      ? [
                          h.span.key("dot").class("size-1.5 rounded-full bg-warning-foreground"),
                          h.span.key("words").class("sr-only").children("Unsaved changes"),
                        ]
                      : null,
                    item.count === undefined
                      ? null
                      : h.span
                          .class("min-w-4 text-center text-xs text-muted-foreground tabular-nums")
                          .children(item.count === null ? "" : `${item.count}`),
                  ),
              ),
            ),
          StripEdges(h),
        ),
      options.aside,
    );
