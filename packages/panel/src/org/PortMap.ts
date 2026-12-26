import type { Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { PlainButton } from "../ui/Button.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import {
  covers,
  mapPieces,
  type OrgRanges,
  type Piece,
  pieceHint,
  placeWithin,
  rangeWeight,
  runsOf,
} from "./portLayout.ts";
import { rangeLabel } from "./portRanges.ts";

export const HATCH = {
  backgroundImage:
    "repeating-linear-gradient(135deg, color-mix(in oklab, var(--muted-foreground) 35%, transparent) 0 1px, transparent 1px 4px)",
};

const FILL: Readonly<Record<Piece["kind"], string>> = {
  reserved: "",
  free: "bg-muted",
  own: "bg-addr-port",
  other: "bg-muted-foreground/50",
  clash: "bg-destructive",
};

const percent = (fraction: number) => `${fraction * 100}%`;

const labelRoom = ({ fromPort, toPort }: Piece) => {
  if (fromPort !== toPort) return "hidden @min-[5rem]:block";
  return fromPort < 10_000 ? "hidden @min-[1.875rem]:block" : "hidden @min-[2.5rem]:block";
};

const Swatch = <M>(h: Html.H<M>, label: string, look: string, hatched = false) =>
  h.li
    .key(label)
    .class("flex items-center gap-1.5")
    .children(
      h.span
        .class("size-2.5 rounded-sm", look)
        .style(hatched ? HATCH : {})
        .attr("aria-hidden", "true"),
      label,
    );

export const PortMap = <M>(
  h: Html.H<M>,
  options: {
    readonly own: Ids.OrgId;
    readonly sets: ReadonlyArray<OrgRanges>;
    readonly names: ReadonlyMap<string, string>;
    readonly used: ReadonlyArray<number>;
    readonly complete: boolean;
  },
) => {
  const { own, sets, names, used, complete } = options;
  const nameOf = (org: string) => names.get(org) ?? "Another organisation";
  const hint = (piece: Piece) => pieceHint(piece, { own, nameOf, used, complete });
  return h.div
    .class("flex min-w-0 flex-col gap-1.5 px-4 pt-4 pb-3")
    .attrs({ "data-slot": "port-map", "data-instant": "Draws the draft to scale as it changes." })
    .children(
      h.div
        .class("flex h-8 w-full overflow-x-auto overflow-y-hidden rounded-md")
        .attrs({ role: "list", "aria-label": "Port map" })
        .children(
          mapPieces(sets, own).map((piece) =>
            h.div
              .key(`${piece.fromPort}`)
              .class(
                "@container relative min-w-1 basis-0 overflow-hidden border-r border-card",
                FILL[piece.kind],
                piece.orgs.length > 0 && "min-w-7",
              )
              .style({
                flexGrow: `${rangeWeight(piece)}`,
                ...(piece.kind === "reserved" ? HATCH : {}),
              })
              .attrs({ role: "listitem", "data-piece": piece.kind })
              .children(
                InfoPopover(h, {
                  key: `piece:${piece.fromPort}`,
                  view: (popover) =>
                    h.span.class("contents").children(
                      popover
                        .trigger({ element: PlainButton(h), openOnHover: true, delay: 500 })
                        .class(
                          "absolute inset-0 flex size-full items-center justify-center focus-ring-inset",
                        )
                        .attrs({
                          tabindex: piece.kind === "own" || piece.kind === "clash" ? "0" : "-1",
                          "aria-label": hint(piece),
                          "data-touch-exempt": "equivalent",
                        })
                        .children(
                          h.span.class("contents").children(
                            piece.kind === "own"
                              ? runsOf(used.filter((port) => covers([piece], port))).map((run) => {
                                  const { left, width } = placeWithin(piece, run);
                                  return h.span
                                    .key(`${run.fromPort}`)
                                    .class("absolute inset-y-0 min-w-0.5 bg-black/55")
                                    .style({
                                      left: `min(${percent(left)}, calc(100% - 0.125rem))`,
                                      width: percent(width),
                                    })
                                    .attr("aria-hidden", "true");
                                })
                              : [],
                          ),
                          piece.kind === "own"
                            ? h.span
                                .class(
                                  "relative rounded-sm bg-card/90 px-0.5 font-mono text-2xs text-foreground",
                                  labelRoom(piece),
                                )
                                .attr("aria-hidden", "true")
                                .children(rangeLabel(piece))
                            : null,
                        ),
                      popover
                        .portal(h.div)
                        ?.children(
                          popover
                            .positioner(h.div.class(INFO_POSITIONER))
                            .children(
                              popover
                                .popup(h.div.class(INFO_POPUP.note, "font-mono tabular-nums"))
                                .children(hint(piece)),
                            ),
                        ) ?? null,
                    ),
                }),
              ),
          ),
        ),
      h.ul
        .class(
          "grid grid-cols-legend items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground sm:flex",
        )
        .children(
          Swatch(h, nameOf(own), "bg-addr-port"),
          sets.some(({ org }) => org !== own)
            ? Swatch(h, "Other organisations", "bg-muted-foreground/50")
            : null,
          Swatch(h, complete ? "Unassigned" : "Unassigned or private", "bg-muted"),
          Swatch(h, "System ports", "", true),
          h.li.key("scale").class("sm:ml-auto").children("Log scale by range size"),
        ),
    );
};
