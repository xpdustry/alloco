import type { Catalog, Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths } from "../../navigation/routes.ts";
import { Badge } from "../../ui/Badge.ts";
import { Icon } from "../../ui/Icons.ts";
import { Link } from "../../ui/Link.ts";
import { ScrollFade } from "../../ui/ScrollFade.ts";
import { QuietValue } from "./unitFormFields.ts";

export interface KnownServer {
  readonly unit: Catalog.FleetUnit;
  readonly project: string;
}

/** The servers that this one waits for or starts before, each leading to its settings. */
export const StartOrderNames = <M>(
  h: Html.H<M>,
  options: {
    readonly org: Ids.OrgId;
    readonly label: string;
    readonly ids: ReadonlyArray<string>;
    readonly known: ReadonlyMap<string, KnownServer>;
    readonly shared: ReadonlyMap<string, string>;
    /** The project of the open server, whose name the page already shows. */
    readonly home: string | undefined;
  },
) => {
  const { org, label, ids, known, shared, home } = options;
  if (ids.length === 0) return QuietValue(h, "None");
  return h.ul
    .class("flex max-h-32 min-w-0 flex-wrap gap-1 overflow-y-auto pointer-coarse:gap-y-0")
    .attr("aria-label", label)
    .onMount(ScrollFade())
    .children(
      ids.map((id) => {
        const server = known.get(id);
        return (
          h.li
            .key(id)
            // The list scrolls, which cuts off what a chip answers to outside its own line.
            .class("flex max-w-full min-w-0 pointer-coarse:py-1.5")
            .children(
              server === undefined
                ? Badge(h, {
                    variant: "outline",
                    size: "sm",
                    className: "h-auto max-w-full py-0.5 wrap-anywhere whitespace-normal",
                  }).children(shared.get(id) ?? `Shared or unavailable server (${id})`)
                : Link(h, paths.server(server.unit.id, "settings", org))
                    .class(
                      "touch-target inline-flex min-h-6 min-w-0 items-center gap-1.5 rounded-md border px-1.5 text-xs focus-ring-inset hover:bg-muted pointer-coarse:min-h-8",
                    )
                    .children(
                      Icon(h, "server", "size-3 shrink-0 text-muted-foreground"),
                      h.span.class("truncate").children(server.unit.name),
                      server.project === home
                        ? null
                        : h.span
                            .class("truncate text-2xs text-muted-foreground")
                            .children(server.project),
                    ),
            )
        );
      }),
    );
};
