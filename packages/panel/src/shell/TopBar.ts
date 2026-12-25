import type { Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { AlertsBell } from "../alerts/AlertsBell.ts";
import type { Liveness } from "../api/LiveEvents.ts";
import { paths } from "../navigation/routes.ts";
import { Button } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import type { Crumb } from "./crumbs.ts";
import { LivePill } from "./LivePill.ts";
import { ThemeMenu } from "./ThemeMenu.ts";

const ITEM = "inline-flex items-center gap-1";

const LinkTo = <M>(h: Html.H<M>, { label, to }: Crumb) =>
  to === undefined
    ? h.span.class("truncate").children(label)
    : Link(h, to, "up")
        .class("touch-pad truncate rounded-sm focus-ring transition-colors hover:text-foreground")
        .children(label);

const Separator = <M>(h: Html.H<M>, key: string, className?: string) =>
  h.li
    .key(key)
    .class(cn("flex [&>svg]:size-3.5", className))
    .attrs({ role: "presentation", "aria-hidden": "true" })
    .children(Icon(h, "chevronRight"));

export const TopBar = <M>(
  h: Html.H<M>,
  options: {
    /** The screen's name, for a place without crumbs. */
    readonly label: string;
    readonly crumbs: ReadonlyArray<Crumb>;
    /** The organisation the screen is in, when its address says so. */
    readonly within: { readonly id: Ids.OrgId; readonly name: string } | null;
    readonly orgId: Ids.OrgId | null;
    readonly open: boolean;
    readonly mac: boolean;
    readonly live: Liveness;
    readonly onToggleSidebar: M;
    readonly onSearch: M;
  },
) => {
  const { label, crumbs, within, orgId, open } = options;
  // More levels than a narrow bar fits. The sidebar already names the first.
  const deep = crumbs.length > 3;
  const last = crumbs.length - 1;
  return h.header
    .key("top-bar")
    .class(
      "@container/bar relative z-20 flex h-12 shrink-0 items-center gap-2 border-b bg-background/95 px-4 backdrop-blur pointer-coarse:h-14 desk:rounded-t-xl",
    )
    .attr("data-chrome-bar", "")
    .children(
      Button(h, {
        variant: "ghost",
        size: "icon-sm",
        className: "touch-target -ml-1",
        label: "Toggle Sidebar",
        expanded: open,
        attrs: { "data-slot": "sidebar-trigger", "data-sidebar": "trigger" },
        onPress: options.onToggleSidebar,
        children: [Icon(h, "sidebar")],
      }),
      h.div.class("mr-1 h-4 w-px shrink-0 self-center bg-border").attr("role", "separator"),
      h.nav
        .class("min-w-0 flex-1")
        .attrs({ "aria-label": "breadcrumb", "data-slot": "breadcrumb" })
        .children(
          h.ol
            .class("flex items-center gap-1.5 text-sm text-muted-foreground")
            .attr("data-slot", "breadcrumb-list")
            .children(
              within === null
                ? null
                : [
                    h.li
                      .key("organisation")
                      .class(ITEM, "min-w-0")
                      .children(LinkTo(h, { label: within.name, to: paths.home(within.id) })),
                    Separator(h, "after-organisation"),
                  ],
              (crumbs.length === 0 ? [{ label }] : crumbs).flatMap((crumb, at) => {
                const tucked = at === 0 && deep && "@max-xl/bar:hidden!";
                return at < last
                  ? [
                      h.li
                        .key(crumb.label)
                        .class(ITEM, "min-w-0", tucked)
                        .children(LinkTo(h, crumb)),
                      Separator(h, `after:${crumb.label}`, cn(tucked)),
                    ]
                  : [
                      h.li
                        .key(`here:${crumb.label}`)
                        .class(ITEM, "min-w-10 shrink-999")
                        .children(
                          h.span
                            .class("truncate text-foreground")
                            .attrs({
                              role: "link",
                              "aria-disabled": "true",
                              "aria-current": "page",
                            })
                            .children(crumb.label),
                        ),
                    ];
              }),
            ),
        ),
      LivePill(h, options.live),
      Button(h, {
        size: "sm",
        className: "gap-2 pr-1 text-muted-foreground",
        opensDialog: true,
        attrs: { "aria-keyshortcuts": "Control+k Meta+k", "data-search-trigger": "" },
        onPress: options.onSearch,
        children: [
          Icon(h, "command"),
          h.span.class("@max-xl/bar:sr-only").children("Search…"),
          h.kbd
            .class(
              "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm bg-muted px-1 font-sans text-xs font-medium text-muted-foreground select-none @xl/bar:ml-4",
            )
            .children(options.mac ? "⌘ K" : "Ctrl K"),
        ],
      }),
      ThemeMenu(h, { key: "theme" }),
      orgId === null
        ? null
        : AlertsBell(h, { key: `bell:${orgId}`, props: { orgId, round: false } }),
    );
};
