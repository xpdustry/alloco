import { Ids } from "@alloco/contract";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import type { View } from "effect/ui";
import { Html } from "effect/ui/html";

import { LiveReadings } from "../api/LiveReadings.ts";
import { paths } from "../navigation/routes.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { Link } from "../ui/Link.ts";
import {
  amountOf,
  amountWithUnit,
  boundText,
  Resource,
  RESOURCE_WORD,
  type ResourceSummary,
  type Segment,
  Used,
  usedNow,
  usedText,
} from "./budgetUsage.ts";

const RESOURCE_ICON: Readonly<Record<Resource, IconName>> = {
  cpu: "cpu",
  memory: "memory",
  disk: "storage",
};

const INKS = [
  { solid: "bg-chart-2", light: "bg-chart-2/40" },
  { solid: "bg-chart-5", light: "bg-chart-5/40" },
  { solid: "bg-chart-4", light: "bg-chart-4/40" },
  { solid: "bg-chart-1", light: "bg-chart-1/40" },
  { solid: "bg-chart-3", light: "bg-chart-3/40" },
  { solid: "bg-tone-database", light: "bg-tone-database/40" },
] as const;

const OTHER_INK = { solid: "bg-muted-foreground/60", light: "bg-muted-foreground/30" } as const;

interface Ink {
  readonly solid: string;
  readonly light: string;
}

export type InkOf = (segment: Segment) => Ink;

export const inksOf =
  (projects: ReadonlyArray<Ids.ProjectId>): InkOf =>
  ({ id, other }) =>
    other
      ? OTHER_INK
      : (INKS[
          Math.max(
            0,
            projects.findIndex((each) => each === id),
          ) % INKS.length
        ] ?? INKS[0]);

const MIN_LABELLED = 0.09;
const MIN_LABELLED_PHONE = 0.2;

const percent = (share: number) => `${share * 100}%`;

const LIVE = {
  props: Schema.Struct({ resource: Resource, used: Used }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: { readings: { query: LiveReadings, args: () => ({}) } },
};

const LiveUsed = Html.component({ name: "LiveUsed", ...LIVE }).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h
      .span()
      .children(
        usedText(
          h.props.resource,
          usedNow(
            h.props.resource,
            h.props.used,
            Option.getOrNull(AsyncResult.value(h.queries.readings)),
          ),
        ),
      ),
});

const SegmentFill = Html.component({
  name: "SegmentFill",
  ...LIVE,
  props: Schema.Struct({
    ...LIVE.props.fields,
    active: Schema.Finite,
    share: Schema.Finite,
    label: Schema.String,
    ink: Schema.String,
  }),
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { resource, used, active, share, label, ink } = h.props;
    const now = usedNow(resource, used, Option.getOrNull(AsyncResult.value(h.queries.readings)));
    const fill = Math.min(1, (now ?? 0) / active);
    return h.span
      .class("contents")
      .children(
        h.span.class("absolute inset-y-0 left-0", ink).style({ width: percent(fill) }),
        share > MIN_LABELLED
          ? h.span
              .class(
                "relative block truncate px-1.5 text-2xs leading-8 font-medium",
                fill >= 0.5 ? "text-primary-foreground/80" : "text-foreground/85",
                share <= MIN_LABELLED_PHONE && "max-sm:hidden",
              )
              .children(label)
          : null,
      );
  },
});

const reservedWord = (resource: Resource) => (resource === "disk" ? "Allocated" : "Reserved");

interface BarOptions {
  readonly orgId: Ids.OrgId;
  readonly resource: Resource;
  readonly summary: ResourceSummary;
  readonly inkOf: InkOf;
}

const Popup = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  popover: Parameters<Parameters<typeof InfoPopover<M>>[1]["view"]>[0],
  look: keyof typeof INFO_POPUP,
  children: C,
) =>
  popover
    .portal(h.div)
    ?.children(
      popover
        .positioner(h.div.class(INFO_POSITIONER))
        .children(popover.popup(h.div.class(INFO_POPUP[look])).children(children)),
    ) ?? null;

const SegmentButton = <M>(h: Html.H<M>, options: BarOptions & { readonly segment: Segment }) => {
  const { orgId, resource, segment, inkOf } = options;
  const { id, label, figure, share, other } = segment;
  const ink = inkOf(segment);
  return InfoPopover(h, {
    key: `${resource}:${id}`,
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h), openOnHover: true, delay: 500 })
          .class(
            "relative h-full shrink-0 overflow-hidden border-r border-card focus-ring-inset",
            ink.light,
          )
          .style({ width: percent(share) })
          .attrs({
            "aria-label": `${label} ${RESOURCE_WORD[resource]} allocation`,
            "data-touch-exempt": "equivalent",
          })
          .children(
            SegmentFill(h, {
              key: `${resource}:${id}`,
              props: {
                resource,
                used: figure.used,
                active: figure.active,
                share,
                label,
                ink: ink.solid,
              },
            }),
          ),
        Popup(h, popover, "note", [
          h.span.class("font-medium").children(label),
          h.dl.class("grid grid-cols-2 gap-x-3 gap-y-0.5 tabular-nums").children(
            h.dt.class("opacity-70").children("Used"),
            h.dd.class("text-right").children(
              LiveUsed(h, {
                key: `hint:${resource}:${id}`,
                props: { resource, used: figure.used },
              }),
            ),
            h.dt.class("opacity-70").children(reservedWord(resource)),
            h.dd.class("text-right").children(amountWithUnit(resource, figure.active)),
          ),
          other
            ? null
            : Link(h, paths.project(Ids.ProjectId.make(id), "servers", orgId))
                .class(
                  "touch-target relative mt-1 w-fit rounded-sm text-brand focus-ring hover:underline",
                )
                .children("Open project"),
        ]),
      ),
  });
};

const ResourceBreakdown = <M>(h: Html.H<M>, options: BarOptions) => {
  const { orgId, resource, summary, inkOf } = options;
  const title = RESOURCE_WORD[resource];
  const icon = Icon(h, RESOURCE_ICON[resource], "text-muted-foreground");
  if (summary.segments.length === 0 && summary.stoppedShare === 0)
    return h.span.class("flex items-center gap-1.5").children(icon, title);
  return InfoPopover(h, {
    key: `breakdown:${resource}`,
    props: { align: "start" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h) })
          .class(
            "-my-1.5 flex min-h-10 items-center gap-1.5 rounded-md focus-ring hover:text-brand pointer-coarse:min-h-11",
          )
          .attrs({ "aria-label": `View ${title} allocations` })
          .children(icon, title, Icon(h, "chevronDown", "size-3.5 text-muted-foreground")),
        Popup(h, popover, "panel", [
          popover.title(h.h4.class("font-medium")).children(`${title} allocations`),
          h.table.class("mt-1 text-right tabular-nums").children(
            h.thead
              .class("text-muted-foreground")
              .children(
                h.tr.children(
                  h.th.class("py-2 text-left font-normal").children("Project"),
                  h.th.class("font-normal").children("Used"),
                  h.th.class("font-normal").children(reservedWord(resource)),
                ),
              ),
            h.tbody.children(
              summary.segments.map((segment) =>
                h.tr
                  .key(segment.id)
                  .class("border-t border-border/60 pointer-coarse:h-11")
                  .children(
                    h.th
                      .class("py-2 text-left font-normal")
                      .attr("scope", "row")
                      .children(
                        h.span.class("flex items-center gap-1.5 wrap-anywhere").children(
                          h.span
                            .class("size-2 shrink-0 rounded-full", inkOf(segment).solid)
                            .attr("aria-hidden", "true"),
                          segment.other
                            ? segment.label
                            : Link(
                                h,
                                paths.project(Ids.ProjectId.make(segment.id), "servers", orgId),
                              )
                                .class(
                                  "touch-target relative rounded-sm focus-ring hover:underline",
                                )
                                .children(segment.label),
                        ),
                      ),
                    h.td.class("pl-2 whitespace-nowrap").children(
                      LiveUsed(h, {
                        key: `row:${resource}:${segment.id}`,
                        props: { resource, used: segment.figure.used },
                      }),
                    ),
                    h.td
                      .class("pl-2 whitespace-nowrap")
                      .children(amountOf(resource, segment.figure.active)),
                  ),
              ),
            ),
          ),
          summary.stopped > 0
            ? h.p
                .class("border-t pt-2 text-muted-foreground")
                .children(`Stopped servers allocate ${amountWithUnit(resource, summary.stopped)}.`)
            : null,
        ]),
      ),
  });
};

const Bar = <M>(h: Html.H<M>, options: BarOptions) => {
  const { resource, summary } = options;
  const { segments, stopped, stoppedShare, mark, over, budget } = summary;
  return h.div.class("relative").children(
    h.div
      .class(
        "flex h-8 w-full overflow-hidden rounded-md bg-muted/40 ring-1 ring-foreground/10 ring-inset",
        over && "ring-destructive/60",
      )
      .children(
        h.div
          .class("contents")
          .children(segments.map((segment) => SegmentButton(h, { ...options, segment }))),
        stoppedShare > 0
          ? InfoPopover(h, {
              key: `${resource}:stopped`,
              view: (popover) =>
                h.span.class("contents").children(
                  popover
                    .trigger({ element: PlainButton(h), openOnHover: true, delay: 500 })
                    .class("h-full shrink-0 bg-hatch focus-ring-inset")
                    .style({ width: percent(stoppedShare) })
                    .attrs({
                      "aria-label": `Stopped servers ${RESOURCE_WORD[resource]} allocation`,
                      "data-touch-exempt": "equivalent",
                    }),
                  Popup(h, popover, "note", [
                    `Stopped servers allocate ${amountWithUnit(resource, stopped)}`,
                  ]),
                ),
            })
          : null,
        budget === null
          ? h.div
              .class("h-full flex-1 bg-linear-to-r from-transparent to-muted-foreground/10")
              .attr("aria-hidden", "true")
          : null,
      ),
    mark === null
      ? null
      : h.div
          .class(
            "absolute -top-1 -bottom-1 w-0.5 rounded-full",
            over ? "bg-destructive" : "bg-foreground/60",
          )
          .style({ left: percent(mark) }),
  );
};

const LegendEntry = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  swatch: string,
  label: string,
  value: C,
) =>
  h.span
    .key(label)
    .class("flex items-center gap-1.5 whitespace-nowrap")
    .children(
      h.span.class(cn("size-2.5 rounded-sm", swatch)).attr("aria-hidden", "true"),
      h.span.class("text-muted-foreground").children(label),
      h.span.class("tabular-nums").children(value),
    );

const Legend = <M>(h: Html.H<M>, resource: Resource, summary: ResourceSummary) => {
  const { budget, held, used, allocated, allocatedComplete } = summary;
  const free = budget === null ? null : budget - held;
  return h.div
    .class("grid grid-cols-2 gap-x-2 gap-y-1 text-xs sm:flex sm:flex-wrap sm:gap-x-5")
    .children(
      LegendEntry(h, "bg-foreground/85", "Used", [
        LiveUsed(h, { key: `legend:${resource}`, props: { resource, used } }),
      ]),
      resource === "disk"
        ? null
        : LegendEntry(h, "bg-foreground/30", "Reserved", [amountOf(resource, held)]),
      LegendEntry(h, "bg-hatch ring-1 ring-foreground/20 ring-inset", "Allocated", [
        boundText(resource, allocated, allocatedComplete),
      ]),
      LegendEntry(
        h,
        "bg-muted ring-1 ring-foreground/10 ring-inset",
        free !== null && free < 0 ? "Over" : "Free",
        [free === null ? "Unlimited" : amountOf(resource, Math.abs(free))],
      ),
    );
};

export const ResourceSection = <M>(h: Html.H<M>, options: BarOptions) => {
  const { resource, summary } = options;
  return h.section
    .key(resource)
    .class("flex flex-col gap-2.5")
    .attr("aria-label", RESOURCE_WORD[resource])
    .children(
      h.div
        .class("flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1")
        .children(
          h.h3.class("text-sm font-medium").children(ResourceBreakdown(h, options)),
          h.span
            .class("text-sm tabular-nums")
            .children(
              h.span.class("text-lg font-medium").children(amountOf(resource, summary.held)),
              h.span
                .class("text-muted-foreground")
                .children(
                  ` of ${summary.budget === null ? "unlimited" : amountWithUnit(resource, summary.budget)}`,
                ),
            ),
        ),
      Bar(h, options),
      Legend(h, resource, summary),
    );
};
