import type { Files } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { PlainButton } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { permissionsOf } from "./filePermissions.ts";

type Entry = Pick<Files.FileEntry, "name" | "mode" | "type">;

export const EntryPermissions = <M>(h: Html.H<M>, entry: Entry) => {
  const permissions = permissionsOf(entry);
  if (permissions === null) return h.span("Unavailable");
  const { summary, symbols, classes } = permissions;
  return InfoPopover(h, {
    key: `permissions-${entry.name}`,
    props: { align: "end" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({
            element: PlainButton(h).class(
              "relative -ml-1.5 inline-flex h-8 items-center gap-1 rounded-md px-1.5 whitespace-nowrap focus-ring after:absolute after:inset-x-0 after:-inset-y-1 hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground @max-lg:-my-1.5 @max-lg:h-7 @max-lg:after:top-0 @max-lg:after:-bottom-0.5",
            ),
          })
          .attrs({ "aria-label": `Permissions for ${entry.name}, ${summary}` })
          .children(summary, Icon(h, "info", "size-3.5")),
        popover.portal(h.div)?.children(
          popover.positioner(h.div.class(INFO_POSITIONER)).children(
            popover
              .popup(h.div.class(INFO_POPUP.panel, "gap-3 text-sm"))
              .attr("data-slot", "popover-content")
              .children(
                h.div.children(
                  popover.title(h.h2.class("font-medium")).children("Basic Linux permissions"),
                  h.p
                    .class("mt-0.5 text-xs wrap-anywhere text-muted-foreground")
                    .children(entry.name),
                ),
                h.dl
                  .class("grid grid-cols-3 gap-x-4 gap-y-1.5 text-xs")
                  .children(
                    classes.map(({ who, rights }) =>
                      h.div
                        .key(who)
                        .class("contents")
                        .children(
                          h.dt.class("text-muted-foreground").children(who),
                          h.dd.class("col-span-2").children(rights),
                        ),
                    ),
                  ),
                entry.type === "symlink"
                  ? h.p
                      .class("text-xs text-muted-foreground")
                      .children("The link target has its own permissions.")
                  : null,
                h.div
                  .class(
                    "flex items-center justify-between border-t pt-2.5 font-mono text-xs text-muted-foreground",
                  )
                  .children(h.code(symbols), h.code(entry.mode)),
              ),
          ),
        ) ?? null,
      ),
  });
};
