import type { Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { consoleLink } from "../server/consoleLink.ts";
import { restartReasons } from "../server/restart.ts";
import { cardOf, recipeIcon, type ServerEntry } from "../server/ServerCard.ts";
import { PhoneServerReadings } from "../server/ServerReadings.ts";
import { Card } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { UnitTile } from "../ui/recipeIcons.ts";
import { StatePill } from "../ui/UnitState.ts";

export const PhoneServerList = <M>(
  h: Html.H<M>,
  options: { readonly entries: ReadonlyArray<ServerEntry>; readonly orgId: Ids.OrgId },
) => {
  const { entries, orgId } = options;
  const consoles = entries.some(({ console }) => console !== "denied");
  return Card(h)
    .key("phone")
    .children(
      h.ul.class("divide-y divide-border/64").children(
        entries.map((entry) => {
          const { unit } = entry;
          const { tone, highlight, note } = cardOf(unit);
          const off = tone === "idle";
          return h.li
            .key(unit.id)
            .class(
              cn(
                "relative flex min-h-12.25 min-w-0 items-center pl-4 transition-colors has-[[data-server-link]:active]:bg-accent/50 max-[23rem]:min-h-11",
                !consoles && "pr-4",
                highlight,
              ),
            )
            .children(
              UnitTile(
                h,
                unit,
                recipeIcon(entry),
                cn("size-7.5 rounded-lg", off && "opacity-60 grayscale"),
              ),
              h.div.class("grid min-w-0 flex-1 gap-0.5 py-1 pl-2.5 max-[23rem]:pl-1.5").children(
                Link(h, paths.server(unit.id, "overview", orgId))
                  .class(
                    cn(
                      "truncate text-sm leading-tight font-semibold outline-none after:absolute after:inset-y-0 after:left-0 after:z-1 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring",
                      consoles ? "after:right-12.5" : "after:right-0",
                      off && "text-muted-foreground",
                    ),
                  )
                  .attr("data-server-link", "")
                  .children(unit.name),
                h.div.class("flex min-w-0 items-center gap-1").children(
                  StatePill(h, unit),
                  restartReasons(unit) === null
                    ? null
                    : h.span
                        .class(
                          "inline-flex shrink-0 items-center gap-0.5 text-2xs font-medium text-warning-foreground max-[23rem]:absolute max-[23rem]:top-0.5 max-[23rem]:left-2 max-[23rem]:rounded-full max-[23rem]:bg-card max-[23rem]:p-0.5",
                        )
                        .children(
                          Icon(h, "restart", "size-3"),
                          h.span
                            .class(cn(tone !== "ok" && "hidden", "max-[23rem]:hidden"))
                            .attr("aria-hidden", "true")
                            .children("Restart"),
                          h.span.class("sr-only").children("Restart needed"),
                        ),
                ),
                note === null
                  ? null
                  : h.div.class("truncate text-xs text-muted-foreground").children(note),
              ),
              PhoneServerReadings(h, { key: `readings-${unit.id}`, props: { unit } }),
              !consoles
                ? null
                : entry.console === "shown"
                  ? consoleLink(h, unit, orgId)
                      .class(
                        "relative z-2 flex w-12.5 shrink-0 items-center justify-center self-stretch text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:bg-accent",
                      )
                      .children(Icon(h, "console", "size-4.5"))
                  : h.span.class("w-12.5 shrink-0").attr("aria-hidden", "true"),
            );
        }),
      ),
    );
};
