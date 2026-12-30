import type { Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { UnitTile } from "../ui/recipeIcons.ts";
import { StateBadge } from "../ui/UnitState.ts";
import { consoleLink } from "./consoleLink.ts";
import { RestartBadge, restartReasons } from "./restart.ts";
import {
  cardOf,
  recipeIcon,
  RunsWhat,
  ServerAddress,
  type ServerEntry,
  ServerNote,
} from "./ServerCard.ts";
import { ServerMeter, ServerNetwork } from "./ServerReadings.ts";
import { ascending, type SortKey } from "./telemetry.ts";

const COLUMNS: ReadonlyArray<{
  readonly id: SortKey;
  readonly label: string;
  readonly look?: string;
  /** Narrow tables fold this column under another and only name it to screen readers. */
  readonly folds?: boolean;
}> = [
  { id: "name", label: "Server" },
  { id: "uptime", label: "Status", look: "@4xl:w-40 @6xl:w-42" },
  {
    id: "address",
    label: "Address",
    look: "@max-4xl:sr-only @4xl:w-44 @5xl:w-56 @6xl:w-64",
    folds: true,
  },
  { id: "cpu", label: "CPU", look: "@4xl:w-28 @5xl:w-32" },
  { id: "memory", label: "Memory", look: "@4xl:w-36 @5xl:w-40" },
  { id: "network", label: "Network", look: "@4xl:w-26 @5xl:w-28" },
];

const GLYPHS = { ascending: "arrowUp", descending: "arrowDown", none: "chevronsUpDown" } as const;

interface TableOptions<M> {
  readonly entries: ReadonlyArray<ServerEntry>;
  readonly orgId: Ids.OrgId;
  readonly sort: SortKey | null;
  readonly onSort: (key: SortKey | null) => M;
  readonly onRetry: M;
}

const Heads = <M>(h: Html.H<M>, { sort, onSort }: TableOptions<M>) =>
  COLUMNS.map(({ id, label, look, folds = false }) => {
    const active = sort === id;
    const direction = !active ? "none" : ascending(id) ? "ascending" : "descending";
    return h.th
      .key(id)
      .class(cn("column-head", look))
      .attrs({ scope: "col", "aria-sort": direction })
      .children(
        folds ? h.span.class("@4xl:hidden").children(label) : null,
        PlainButton(h)
          .class(
            cn(
              "touch-target relative -mx-1.5 inline-flex h-7 items-center gap-1 rounded-sm px-1.5 focus-ring hover:bg-accent/60 hover:text-foreground motion-safe:transition-colors",
              active && "text-foreground",
              folds && "@max-4xl:hidden",
            ),
          )
          .on("click", onSort(active ? null : id))
          .children(label, Icon(h, GLYPHS[direction], cn("size-3", !active && "opacity-40"))),
      );
  });

const ServerRow = <M>(
  h: Html.H<M>,
  entry: ServerEntry,
  options: TableOptions<M> & { readonly consoles: boolean },
) => {
  const { unit } = entry;
  const { tone, highlight, note } = cardOf(unit);
  const off = tone === "idle";
  const reasons = restartReasons(unit);
  const cell = (name: string) => h.td.key(name).attr("data-cell", name);
  return h.tr
    .key(unit.id)
    .class(
      "group/row relative border-t border-border/60 transition-colors first:border-t-0 @4xl:h-11.5 @4xl:*:px-2.5 @4xl:*:py-1.5 @4xl:*:align-middle @4xl:*:first:pl-4 @4xl:*:last:pr-4",
      highlight ?? "hover:bg-muted/35",
    )
    .attr("data-server-row", "")
    .children(
      h.td.class("min-w-0", off && "text-muted-foreground").children(
        h.div.class("flex min-w-0 items-center gap-2.5").children(
          UnitTile(h, unit, recipeIcon(entry), cn("size-7", off && "opacity-55 grayscale")),
          h.div.class("min-w-0 flex-1").children(
            h.div.class("flex min-w-0 items-center gap-1.5").children(
              Link(h, paths.server(unit.id, "overview", options.orgId))
                .class(
                  "min-w-0 truncate text-sm leading-4.5 font-semibold tracking-tight outline-none after:absolute after:inset-0 after:z-1 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset",
                )
                .attr("data-server-row-link", "")
                .children(unit.name),
              reasons === null
                ? null
                : RestartBadge(h, reasons, "pointer-events-none h-4.5 shrink-0 px-1.5 text-2xs"),
            ),
            h.div
              .class(
                "mt-0.5 flex min-w-0 gap-x-1.5 text-2xs leading-3.5 text-muted-foreground empty:hidden",
              )
              .children(RunsWhat(h, entry)),
          ),
        ),
      ),
      cell("status").children(
        h.div
          .class("pointer-events-none flex items-center")
          .children(StateBadge(h, unit, { uptime: true })),
      ),
      cell("address").children(
        ServerAddress(h, { entry, orgId: options.orgId, onRetry: options.onRetry }),
      ),
      ...(note === null
        ? [
            cell("cpu").children(ServerMeter(h, { key: "cpu", props: { unit, metric: "cpu" } })),
            cell("memory").children(
              ServerMeter(h, { key: "memory", props: { unit, metric: "memory" } }),
            ),
            cell("network").children(
              ServerNetwork(h, { key: "network", props: { unit, inTable: true } }),
            ),
          ]
        : [cell("note").attr("colspan", "3").children(ServerNote(h, note))]),
      options.consoles
        ? cell("console")
            .class("@4xl:pr-3 @4xl:pl-1.5", entry.console === "shown" && "text-right")
            .children(
              entry.console === "shown"
                ? consoleLink(h, unit, options.orgId)
                    .class(
                      "relative z-10 inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground/80 focus-ring transition-colors group-hover/row:text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
                    )
                    .children(Icon(h, "console"))
                : null,
            )
        : null,
    );
};

export const ServerTable = <M>(h: Html.H<M>, options: TableOptions<M>) => {
  const consoles = options.entries.some(({ console }) => console !== "denied");
  return h.div
    .key("table")
    .class("overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10")
    .children(
      h.table
        .class("w-full table-fixed text-left text-xs tabular-nums")
        .attrs({
          "aria-label": "Servers",
          "data-server-table": "",
          "data-has-console": consoles ? "" : undefined,
        })
        .children(
          h.thead
            .class("border-b border-border")
            .children(
              h.tr
                .class("@4xl:*:px-2.5 @4xl:*:first:pl-4 @4xl:*:last:pr-4")
                .children(
                  Heads(h, options),
                  consoles
                    ? h.th
                        .class("column-head @4xl:w-12 @4xl:pr-3 @4xl:pl-1.5")
                        .attr("scope", "col")
                        .children(h.span.class("sr-only").children("Console"))
                    : null,
                ),
            ),
          h.tbody.children(
            options.entries.map((entry) => ServerRow(h, entry, { ...options, consoles })),
          ),
        ),
    );
};
