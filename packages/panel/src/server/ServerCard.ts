import type { Catalog, Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import type { Tone } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { Card } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { iconOf, UnitTile } from "../ui/recipeIcons.ts";
import { StateBadge } from "../ui/UnitState.ts";
import { AddressLine } from "./network/AddressLine.ts";
import { type Address, primaryAddress } from "./network/unitAddresses.ts";
import { RestartBadge, restartReasons } from "./restart.ts";
import { ServerMeters, ServerNetwork } from "./ServerReadings.ts";
import { isRunning, viewOf } from "./unitView.ts";

type Unit = Catalog.Unit;

const HIGHLIGHT: Partial<Readonly<Record<Tone, string>>> = {
  danger: "bg-destructive/8 hover:bg-destructive/12",
  warn: "bg-warning/6 hover:bg-warning/10",
};

export const cardOf = (unit: Unit | Catalog.FleetUnit) => {
  const { tone } = viewOf(unit);
  return {
    tone,
    highlight: HIGHLIGHT[tone],
    // A failure explains itself on the server's own page.
    note: tone === "busy" && unit.setup === null ? unit.runtime.cause : null,
  };
};

export type AddressRead =
  | { readonly state: "loading" }
  | { readonly state: "failed" }
  | {
      readonly state: "read";
      readonly addresses: ReadonlyArray<Address>;
      /** Whether the reader may open the page with all of them. */
      readonly listed: boolean;
    };

export interface ServerEntry {
  readonly unit: Unit;
  readonly recipe: Catalog.Recipe | undefined;
  readonly address: AddressRead;
  readonly console: "shown" | "checking" | "denied";
}

const shortImage = (image: string) => {
  const [named = image] = image.split("@");
  return named.split("/").at(-1) ?? named;
};

/** The recipe and the image, or only the recipe when the image repeats its name. */
export const RunsWhat = <M>(
  h: Html.H<M>,
  { unit, recipe }: Pick<ServerEntry, "unit" | "recipe">,
) => {
  const image = unit.config?.process?.image;
  const short = image === undefined ? null : shortImage(image);
  const repeats =
    recipe !== undefined && short?.split(":")[0]?.toLowerCase() === recipe.name.toLowerCase();
  const part = "pointer-events-none min-w-0 truncate";
  return [
    recipe === undefined ? null : h.span.key("recipe").class(part).children(recipe.name),
    short === null || repeats
      ? null
      : h.span.key("image").class(cn(part, "font-mono")).children(short),
  ];
};

export const recipeIcon = ({ recipe }: Pick<ServerEntry, "recipe">) =>
  recipe === undefined ? null : iconOf(recipe);

export const ServerAddress = <M>(
  h: Html.H<M>,
  options: {
    readonly entry: ServerEntry;
    readonly orgId: Ids.OrgId;
    readonly onRetry: M;
  },
) => {
  const { entry, orgId, onRetry } = options;
  const { unit, address } = entry;
  if (address.state === "loading")
    return h.span
      .key("address")
      .class("my-1 block h-4 w-32 max-w-full rounded bg-muted")
      .attr("aria-busy", "true")
      .children(h.span.class("sr-only").children("Loading address"));
  if (address.state === "failed")
    return h.span.key("address").children(
      Button(h, {
        variant: "ghost",
        size: "sm",
        className: "relative z-10 text-warning-foreground",
        label: `Retry address for ${unit.name}`,
        onPress: onRetry,
        children: [Icon(h, "restart"), "Retry address"],
      }),
    );
  const first = primaryAddress(address.addresses);
  const extra =
    address.addresses.filter(({ kind }) => first?.kind === "inside" || kind !== "inside").length -
    1;
  return h.div
    .key("address")
    .class("flex min-h-6 min-w-0 items-center gap-2 text-xs")
    .children(
      first === undefined ? null : AddressLine(h, first, { key: first.text }),
      address.listed && extra > 0
        ? Link(h, paths.server(unit.id, "network", orgId))
            .key("more")
            .class(
              "relative z-10 flex h-6 min-w-6 items-center justify-center rounded-md text-muted-foreground focus-ring hover:bg-muted hover:text-foreground",
            )
            .attr("aria-label", `View all addresses for ${unit.name}`)
            .children(`+${extra}`)
        : null,
    );
};

export const ServerNote = <M>(h: Html.H<M>, note: string) =>
  h.p.class("line-clamp-3 text-xs wrap-anywhere text-muted-foreground").children(note);

const FRAME: Partial<Readonly<Record<Tone, string>>> = {
  idle: "border-dashed border-foreground/20 bg-transparent inset-shadow-none hover:border-foreground/35",
  danger: "border-destructive/40 inset-shadow-none hover:border-destructive/60",
  warn: "border-warning/40 inset-shadow-none hover:border-warning/60",
};

export const ServerCard = <M>(
  h: Html.H<M>,
  options: {
    readonly entry: ServerEntry;
    readonly orgId: Ids.OrgId;
    readonly onRetry: M;
  },
) => {
  const { entry, orgId } = options;
  const { unit } = entry;
  const { tone, highlight, note } = cardOf(unit);
  const off = tone === "idle";
  const reasons = restartReasons(unit);
  return Card(
    h,
    cn(
      "@container/server relative gap-1.5 px-4 py-3 transition-colors hover:border-foreground/20",
      highlight,
      FRAME[tone],
    ),
  )
    .key(unit.id)
    .children(
      h.div.class("flex min-w-0 items-start gap-2.5", off && "text-muted-foreground").children(
        UnitTile(h, unit, recipeIcon(entry), cn("size-8", off && "opacity-60 grayscale")),
        h.div.class("min-w-0 flex-1").children(
          Link(h, paths.server(unit.id, "overview", orgId))
            .class(
              "block min-w-0 text-base leading-5 font-semibold wrap-anywhere outline-none after:absolute after:inset-0 after:z-1 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset",
            )
            .children(unit.name),
          h.div
            .class("mt-1 flex min-w-0 gap-x-2 text-xs text-muted-foreground")
            .children(RunsWhat(h, entry)),
        ),
        h.div
          // A narrow card gives the room of the uptime to the name.
          .class("pointer-events-none flex items-center @max-sm/server:[&_[data-uptime]]:hidden")
          .children(StateBadge(h, unit, { uptime: true })),
      ),
      note === null
        ? ServerMeters(h, { key: "meters", props: { unit } })
        : ServerNote(h, note).key("note"),
      h.div
        .class("mt-auto flex min-h-6 min-w-0 items-center justify-between gap-3")
        .children(
          ServerAddress(h, options),
          reasons !== null
            ? RestartBadge(h, reasons, "pointer-events-none").key("restart")
            : isRunning(unit)
              ? ServerNetwork(h, { key: "network", props: { unit, inTable: false } })
              : null,
        ),
    );
};
