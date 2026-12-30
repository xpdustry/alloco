import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Badge } from "./Badge.ts";
import { Card } from "./Card.ts";
import { cn } from "./cn.ts";
import { holds } from "./holds.ts";
import { Icon, type IconName } from "./Icons.ts";
import { InfoNote } from "./InfoNote.ts";

/** How many of a list show while a filter may hide some. */
export interface Count {
  readonly shown: number;
  readonly total: number | string;
}

/** Keeps the room of the longest count, so that filtering a list moves nothing beside it. */
const roomOf = ({ total }: Count) => ({
  "--count-room": `calc(${2 * `${total}`.length + 4}ch + 0.5rem)`,
});

const CountBadge = <M>(h: Html.H<M>, count: string | Count) => {
  const badge = Badge(h, { variant: "secondary", size: "sm", className: "tabular-nums" }).attr(
    "aria-live",
    "polite",
  );
  if (typeof count === "string")
    return h.span.class("flex text-xs").children(badge.children(count));
  return h.span
    .class("flex text-xs @sm/group:min-w-(--count-room)")
    .style(roomOf(count))
    .children(
      count.shown === count.total
        ? badge.children(`${count.total}`)
        : badge.children(
            h.span.children(
              `${count.shown}`,
              h.span.class("@max-sm/group:sr-only").children(` of ${count.total}`),
              h.span
                .class("@sm/group:hidden")
                .attr("aria-hidden", "true")
                .children(`/${count.total}`),
            ),
          ),
    );
};

interface Head<Tools, Actions, About, Note, Facts> {
  readonly id: string;
  readonly title?: string;
  /** Lets a button that disappears hand its focus to the title. */
  readonly focusable?: boolean;
  readonly icon?: IconName;
  readonly count?: string | Count | undefined;
  /** What the group is for. It waits behind a mark beside the title, as most people know it. */
  readonly description?: string;
  /** A short fact beside the title, for a list whose place must not depend on it. */
  readonly note?: Note;
  /** A description that needs more than text. */
  readonly about?: About;
  /** What is true now, such as a draft's state, on a line under the title. */
  readonly facts?: Facts;
  readonly toolbar?: Tools;
  readonly actions?: Actions;
}

/** Beside the buttons there is room for three words a line on a phone, so facts go under them. */
const factsLook = ({
  icon,
  actions,
}: Pick<Head<unknown, unknown, unknown, unknown, unknown>, "icon" | "actions">) =>
  cn(
    "text-xs text-pretty text-muted-foreground @max-lg/group:order-last @max-lg/group:basis-full",
    actions === undefined ? "@max-lg/group:-mt-2" : "@max-lg/group:-mt-1",
    icon !== undefined && "@max-lg/group:pl-11 @max-[22rem]/group:pl-0",
  );

export const GroupHead = <
  M,
  const Tools extends View.Children<M> = [],
  const Actions extends View.Children<M> = [],
  const About extends View.Children<M> = [],
  const Note extends View.Children<M> = [],
  const Facts extends View.Children<M> = [],
>(
  h: Html.H<M>,
  head: Head<Tools, Actions, About, Note, Facts>,
) => {
  const about = head.about ?? (head.description === undefined ? undefined : [head.description]);
  return h.div
    .class("flex min-w-0 flex-wrap items-center gap-2 pointer-coarse:gap-y-3")
    .attr("data-slot", "group-head")
    .children(
      head.icon === undefined
        ? null
        : h.span
            .class(
              // The narrowest phones need its room for the title and its buttons.
              "mr-1 grid size-8 shrink-0 @max-[22rem]/group:hidden place-items-center rounded-lg tile-ink [&_svg]:size-4.5",
              head.facts !== undefined && "self-start",
            )
            .attrs({ "data-slot": "tile", "aria-hidden": "true" })
            .children(Icon(h, head.icon)),
      head.title === undefined
        ? null
        : h.div
            .class(
              "mr-auto flex min-w-0 flex-1 flex-col @max-lg/group:contents",
              (head.facts ?? head.note) === undefined ? "basis-auto" : "basis-28 pr-2",
            )
            .children(
              h.div
                .class(
                  "flex min-h-8 min-w-0 items-center gap-x-3 @max-lg/group:mr-auto @max-lg/group:flex-1 @max-lg/group:basis-auto",
                )
                .children(
                  h.h2
                    .class(
                      "flex min-w-0 items-center gap-2 font-heading text-base leading-6 font-semibold wrap-anywhere outline-none",
                    )
                    .id(head.id)
                    .attr("tabindex", head.focusable === true ? "-1" : undefined)
                    .children(
                      head.title,
                      head.count === undefined ? null : CountBadge(h, head.count),
                    ),
                  about === undefined
                    ? null
                    : InfoNote(h, {
                        key: `about:${head.id}`,
                        label: `About ${head.title}`,
                        look: "-ml-1 grid size-6 place-items-center text-muted-foreground/75 hover:text-foreground",
                        children: [Icon(h, "info", "size-3.5")],
                        note: [h.p.class("text-pretty").children(about)],
                      }),
                  head.note === undefined
                    ? null
                    : h.div
                        .class(
                          "hidden min-w-0 flex-1 truncate text-xs text-muted-foreground @md/group:block",
                        )
                        .children(head.note),
                ),
              head.facts === undefined
                ? null
                : h.div
                    .class(factsLook(head))
                    .attr("data-slot", "group-facts")
                    .children(head.facts),
            ),
      head.toolbar === undefined
        ? null
        : h.div
            .class(
              "flex min-w-0 items-center gap-2 empty:hidden pointer-coarse:gap-3 *:data-quick-filter:min-w-0 *:data-quick-filter:flex-1",
              head.title === undefined
                ? "mr-auto flex-1 has-data-quick-filter:basis-56 *:data-quick-filter:max-w-sm"
                : "order-last basis-full @3xl/group:order-none @3xl/group:basis-auto @3xl/group:*:data-quick-filter:w-60 @3xl/group:*:data-quick-filter:flex-none",
            )
            .attr("data-slot", "group-toolbar")
            .children(head.toolbar),
      head.actions === undefined
        ? null
        : h.div
            .class(
              "ml-auto flex min-w-0 flex-wrap items-center gap-2 empty:hidden pointer-coarse:gap-3",
            )
            .children(head.actions),
    );
};

/** Messages about a group stand above its card, on their own. */
export const GroupNotices = <M, const N extends View.Children<M>>(h: Html.H<M>, notices: N) =>
  h.div
    .key("notices")
    .class("flex min-w-0 flex-col gap-3 not-has-[>*:not([hidden]):not(:empty)]:hidden")
    .attr("data-slot", "group-notices")
    .children(notices);

export const Group = <
  M,
  const C extends View.Children<M>,
  const Tools extends View.Children<M> = [],
  const Actions extends View.Children<M> = [],
  const About extends View.Children<M> = [],
  const Note extends View.Children<M> = [],
  const Facts extends View.Children<M> = [],
  const N extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: Head<Tools, Actions, About, Note, Facts> & {
    readonly label?: string;
    readonly tone?: "danger";
    readonly className?: string;
    readonly notices?: N;
    /** Without any, there is no card. */
    readonly children: C;
  },
) =>
  h.section
    .class("@container/group flex min-w-0 flex-col gap-3")
    .attrs({
      "data-slot": "group",
      "aria-labelledby": options.title === undefined ? undefined : options.id,
      "aria-label": options.label,
    })
    .children(
      options.title === undefined && options.toolbar === undefined && options.actions === undefined
        ? null
        : GroupHead(h, options),
      holds(options.notices) ? GroupNotices(h, options.notices ?? []) : null,
      !holds(options.children)
        ? null
        : Card(
            h,
            cn(
              options.tone === "danger" && "border-destructive-border inset-shadow-none",
              options.className,
            ),
          )
            .attr("data-tone", options.tone)
            .children(options.children),
    );
