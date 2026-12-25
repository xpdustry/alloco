import * as DateTime from "effect/DateTime";
import type { Html } from "effect/ui/html";

import { dayHeading } from "../ui/RelativeTime.ts";
import { type ActivityPlace, ActivityRow } from "./ActivityRow.ts";
import { isGroup, type Item } from "./historyTimeline.ts";

const momentOf = (item: Item) => (isGroup(item) ? item.entries[0].at : item.at);

const byDay = (items: ReadonlyArray<Item>) => {
  const days: Array<{
    readonly key: string;
    readonly at: DateTime.Utc;
    readonly items: Array<Item>;
  }> = [];
  for (const item of items) {
    const at = momentOf(item);
    const key = DateTime.toDateUtc(at).toDateString();
    const last = days.at(-1);
    if (last?.key === key) last.items.push(item);
    else days.push({ key, at, items: [item] });
  }
  return days;
};

export const ActivityFeed = <M>(
  h: Html.H<M>,
  options: {
    readonly items: ReadonlyArray<Item>;
    readonly place: ActivityPlace;
    readonly now: DateTime.Utc | null;
    readonly opened: ReadonlyArray<string>;
    readonly onToggle: (ids: ReadonlyArray<string>, open: boolean) => M;
  },
) =>
  h.div.class("@container").children(
    byDay(options.items).map((day) => {
      const { label, date } = dayHeading(day.at, options.now ?? day.at);
      return h.section
        .key(day.key)
        .class("grid gap-y-1 py-2 first:pt-0 last:pb-0")
        .children(
          h.h3
            .class(
              "flex items-center gap-1.5 text-xs after:ml-2 after:h-px after:flex-1 after:bg-border/60",
            )
            .children(
              h.span
                .class("font-medium text-foreground")
                .children(options.now === null ? date : label),
              h.span.class("text-muted-foreground").children(options.now === null ? null : date),
            ),
          h.ol
            .class("-mx-3 min-w-0")
            .children(day.items.map((item) => ActivityRow(h, item, options.place, options))),
        );
    }),
  );
