import { Catalog } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import type { Query } from "effect/ui";
import { Html } from "effect/ui/html";

import { LiveReadings, type Rate, type Readings } from "../api/LiveReadings.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { cores } from "../ui/format.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { cpuFigure, percent, UsageBar, usageTone } from "../ui/Usage.ts";
import {
  cpuCap,
  formatMemory,
  formatPair,
  formatRate,
  type Live,
  liveOf,
  memoryCap,
  totalRate,
} from "./telemetry.ts";
import { isActive } from "./unitView.ts";

const NO_READINGS: Readings = new Map();

export const readingsOf = (read: Query.Result<typeof LiveReadings>): Readings =>
  AsyncResult.isSuccess(read) ? read.value : NO_READINGS;

export const readingQueries = { readings: { query: LiveReadings, args: () => ({}) } } as const;

const Metric = Schema.Literals(["cpu", "memory"]);
type Metric = typeof Metric.Type;

const Meter = <M>(
  h: Html.H<M>,
  options: {
    readonly metric: Metric;
    readonly unit: Catalog.Unit;
    readonly live: Live;
    readonly compact: boolean;
  },
) => {
  const { metric, unit, live, compact } = options;
  const { sample } = live;
  const part = live[metric];
  const cap = metric === "cpu" ? cores(cpuCap(unit)) : formatMemory(memoryCap(unit));
  const detail =
    sample === undefined
      ? `${cap} cap`
      : metric === "cpu"
        ? `${cpuFigure(sample.cpuCores)} / ${cap}`
        : formatPair(formatMemory(sample.memoryBytes), cap);
  return h.div
    .key(metric)
    .class("pointer-events-none flex min-w-0 flex-col gap-1")
    .children(
      h.span
        .class("flex items-center justify-between gap-1 text-xs")
        .children(
          h.span
            .class(compact ? "sr-only" : "text-muted-foreground")
            .children(metric === "cpu" ? "CPU" : "Memory"),
          h.span
            .class(
              cn(
                "shrink-0 font-mono",
                compact && "@4xl:min-w-7",
                part === undefined ? "text-muted-foreground" : usageTone(part),
              ),
            )
            .children(
              ...(part !== undefined
                ? [percent(part)]
                : compact
                  ? [
                      h.span.attr("aria-hidden", "true").children("–"),
                      h.span.class("sr-only").children(isActive(unit) ? "No reading yet" : "Off"),
                    ]
                  : ["–"]),
            ),
          compact
            ? h.span
                .class(
                  "hidden min-w-0 flex-1 truncate text-right text-2xs text-muted-foreground tabular-nums @4xl:block",
                )
                .children(detail)
            : null,
        ),
      UsageBar(h, {
        part: part ?? 0,
        quiet: part !== undefined || !isActive(unit),
        className: "h-1 bg-foreground/15",
      }),
      compact ? null : h.span.class("truncate text-2xs text-muted-foreground").children(detail),
    );
};

const UnitProps = { unit: Schema.toType(Catalog.Unit) } as const;

/** One figure of a server, alone in its cell so that a new reading redraws nothing else. */
export const ServerMeter = Html.component({
  name: "ServerMeter",
  props: Schema.Struct({ ...UnitProps, metric: Metric }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: readingQueries,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    Meter(h, {
      metric: h.props.metric,
      unit: h.props.unit,
      live: liveOf(h.props.unit, readingsOf(h.queries.readings)),
      compact: true,
    }),
});

export const ServerMeters = Html.component({
  name: "ServerMeters",
  props: Schema.Struct(UnitProps),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: readingQueries,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { unit } = h.props;
    const live = liveOf(unit, readingsOf(h.queries.readings));
    return h.div
      .class("grid grid-cols-2 gap-4 tabular-nums")
      .children(
        Meter(h, { metric: "cpu", unit, live, compact: false }),
        Meter(h, { metric: "memory", unit, live, compact: false }),
      );
  },
});

const RatePopover = <M>(h: Html.H<M>, name: string, rate: Rate, inTable: boolean) => {
  const [value = "", size = ""] = formatRate(totalRate(rate)).split(" ");
  const label = `Network traffic for ${name}`;
  return InfoPopover(h, {
    key: `rate-${name}`,
    props: { align: "end" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h), openOnHover: true, delay: 500 })
          .class(
            "touch-target relative z-10 inline-flex h-6 shrink-0 items-center gap-1 rounded align-top text-xs whitespace-nowrap text-muted-foreground focus-ring hover:text-foreground aria-expanded:text-foreground",
            inTable ? "-my-0.5" : "-my-1",
          )
          .children(
            h.span.class("sr-only").children(`${label}, `),
            inTable ? null : Icon(h, "arrowsUpDown", "size-3.5"),
            h.span
              .class("flex items-center gap-1")
              .children(h.span.class("font-mono text-foreground").children(value), ` ${size}`),
          ),
        popover.portal(h.div)?.children(
          popover.positioner(h.div.class(INFO_POSITIONER)).children(
            popover
              .popup(h.div.class(INFO_POPUP.note))
              .attr("aria-label", label)
              .children(
                h.dl
                  .class("grid grid-cols-label-value gap-x-4 gap-y-1 text-xs")
                  .children(
                    h.dt.class("text-muted-foreground").children("In"),
                    h.dd.class("text-right font-mono").children(formatRate(rate.rxBytesPerSec)),
                    h.dt.class("text-muted-foreground").children("Out"),
                    h.dd.class("text-right font-mono").children(formatRate(rate.txBytesPerSec)),
                  ),
              ),
          ),
        ),
      ),
  });
};

export const ServerNetwork = Html.component({
  name: "ServerNetwork",
  props: Schema.Struct({ ...UnitProps, inTable: Schema.Boolean }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: readingQueries,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { unit, inTable } = h.props;
    const { rate } = liveOf(unit, readingsOf(h.queries.readings));
    return h.span
      .class("contents")
      .children(
        rate === null
          ? inTable
            ? h.span.class("font-mono leading-5 text-muted-foreground").children("–")
            : null
          : RatePopover(h, unit.name, rate, inTable),
      );
  },
});

/** Two shares of a limit for a phone's row. A missing reading and a stopped server read apart. */
export const PhoneReadings = <M>(
  h: Html.H<M>,
  load: {
    readonly cpu: number | undefined;
    readonly memory: number | undefined;
    readonly active: boolean;
  },
) =>
  h.span
    .class(
      "grid w-25 flex-none grid-cols-2 text-right text-xs leading-4 font-semibold tabular-nums max-[23rem]:w-20 [&_small]:mb-(--line-gap,0.125rem)",
    )
    .attrs({ "data-slot": "mobile-readings", "data-columns": "" })
    .children(
      (
        [
          ["CPU", load.cpu],
          ["RAM", load.memory],
        ] as const
      ).map(([label, part]) => {
        const tone = load.active && part !== undefined ? usageTone(part) : undefined;
        return h.span
          .key(label)
          .children(
            h.small
              .class("block text-2xs leading-4.5 font-normal tracking-wide text-muted-foreground")
              .children(label),
            " ",
            !load.active
              ? h.span.class("text-muted-foreground").children("Off")
              : part === undefined
                ? h.span
                    .class("text-muted-foreground")
                    .children(
                      h.span.attr("aria-hidden", "true").children("–"),
                      h.span.class("sr-only").children("No reading yet"),
                    )
                : h.span.class(cn(tone, tone !== undefined && "font-bold")).children(percent(part)),
          );
      }),
    );

export const PhoneServerReadings = Html.component({
  name: "PhoneServerReadings",
  props: Schema.Struct({ unit: Schema.toType(Schema.Union([Catalog.Unit, Catalog.FleetUnit])) }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: readingQueries,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { unit } = h.props;
    const { cpu, memory } = liveOf(unit, readingsOf(h.queries.readings));
    return PhoneReadings(h, { cpu, memory, active: isActive(unit) });
  },
});
