import type { Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths, type Root, type Route, standing } from "../navigation/routes.ts";
import { PlainButton } from "../ui/Button.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";

interface Destination {
  readonly root: Root;
  readonly label: string;
  readonly icon: IconName;
  readonly to: string;
}

const destinationsOf = (orgId: Ids.OrgId | null, waiting: boolean): ReadonlyArray<Destination> => [
  { root: "fleet", label: "Fleet", icon: "layers", to: paths.home(orgId) },
  ...(orgId === null && !waiting
    ? []
    : [
        {
          root: "activity",
          label: "Activity",
          icon: "activity",
          to: orgId === null ? paths.fleet : paths.feed(orgId),
        } as const,
      ]),
  { root: "recipes", label: "Recipes", icon: "book", to: paths.recipes },
  { root: "settings", label: "Settings", icon: "settings", to: paths.settings },
];

/** The phone's navigation. It hides for a `data-dockless` screen, the keyboard and unsaved changes. */
export const Dock = <M>(
  h: Html.H<M>,
  options: {
    readonly route: Route;
    readonly orgId: Ids.OrgId | null;
    /** The organisations are still loading. */
    readonly waiting: boolean;
    readonly update: boolean;
    readonly onJump: M;
  },
) => {
  const { orgId, waiting, update } = options;
  const { root, depth } = standing(options.route);
  const destinations = destinationsOf(orgId, waiting);
  return h.nav
    .key("dock")
    .attrs({
      "aria-label": "Main",
      "data-phone-dock": "",
      inert: orgId === null && waiting ? "" : undefined,
    })
    .children(
      h.div
        .attr("data-destinations", "")
        .style({
          "--at": `${destinations.findIndex((each) => each.root === root)}`,
          "--count": `${destinations.length}`,
        })
        .children(
          destinations.map((each) => {
            const marked = each.root === "settings" && update;
            return Link(h, each.to, "root")
              .key(each.root)
              .attr("aria-current", each.root !== root ? undefined : depth === 0 ? "page" : "true")
              .children(
                h.span
                  .class("relative")
                  .children(
                    Icon(h, each.icon),
                    marked
                      ? h.span
                          .class("absolute -top-0.5 -right-1 size-2 rounded-full bg-info")
                          .attr("aria-hidden", "true")
                      : null,
                  ),
                each.label,
                marked ? h.span.class("sr-only").children(", 1 update") : null,
              );
          }),
        ),
      orgId === null && !waiting
        ? null
        : PlainButton(h)
            .key("jump")
            .class("focus-ring")
            .attrs({
              "aria-label": "Jump to server",
              "aria-haspopup": "dialog",
              "data-search-trigger": "",
            })
            .on("click", options.onJump)
            .children(Icon(h, "search", "size-6")),
    );
};
