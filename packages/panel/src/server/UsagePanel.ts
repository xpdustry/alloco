import { Bytes, Catalog, Ids, type Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Subscription, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ServerClient } from "../api/ServerApi.ts";
import { UnitMetrics } from "../api/UnitMetrics.ts";
import { PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Card } from "../ui/Card.ts";
import { ticks } from "../ui/clock.ts";
import { cn } from "../ui/cn.ts";
import { cores } from "../ui/format.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { type ChartLine, formatFigure, Sparkline, type Stamp } from "../ui/Sparkline.ts";
import { TONE } from "../ui/sparklineDrawing.ts";
import { usageTone } from "../ui/Usage.ts";
import { MeasureDisk } from "./diskUsage.ts";
import {
  alignedEnd,
  currentOf,
  hasPoints,
  type MetricPoints,
  pointsOf,
  Range,
  RANGES,
  readingsOf,
  type Stat,
  statsOf,
  type UsageNotice,
  usageNoticeOf,
} from "./metrics.ts";
import { cpuCap, formatPair, formatRate, memoryCap } from "./telemetry.ts";
import { isActive } from "./unitView.ts";

const UsageMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.DateTimeUtc },
  WentQuiet: { at: Schema.Finite },
  ClickedRetry: {},
});
type H = Html.H<typeof UsageMessage.Type>;

class ReadMetricsAgain extends Command.Service<ReadMetricsAgain>()("panel/ReadMetricsAgain", {
  args: { unitId: Ids.UnitId },
  success: Schema.Void,
  error: Schema.Never,
  invalidates: ({ unitId }) => [UnitMetrics.entry({ unitId })],
}) {
  static readonly layer = ReadMetricsAgain.toLayer(() => Effect.void);
}

/** How long after the newest sample arrives the cards keep calling it current. */
const STALE = Duration.seconds(15);
const LAG_MS = 2500;

const STAMPS: Readonly<Record<Range, Stamp>> = {
  "1m": "seconds",
  "1h": "minutes",
  "24h": "minutes",
  "7d": "days",
};

/** On a phone, tall enough for a finger. */
const CHART = "h-11 desk:h-8 desk:@xl:h-10";

/** The phone lays the readings out in one card, a hairline between them. */
const FRAME = "flex flex-col overflow-clip rounded-xl bg-card ring-1 ring-foreground/10";

interface Plot {
  readonly range: Range;
  /** How far apart the drawn points are. */
  readonly stepMs: number;
  readonly plotted: boolean;
  readonly end: number;
  readonly live: boolean;
}

const newestAt = (metrics: Runtime.UnitMetrics | null, unit: Catalog.Unit) => {
  const latest = currentOf(metrics?.samples ?? [], isActive(unit) ? unit.runtime.runId : null);
  return latest === undefined ? null : DateTime.toEpochMillis(latest.sample.sampledAt);
};

const Chart = (
  h: H,
  plot: Plot,
  options: {
    readonly label: string;
    readonly lines: ReadonlyArray<ChartLine>;
    readonly max: number;
    readonly fits?: boolean;
  },
) => {
  const { seconds, words } = RANGES[plot.range];
  if (!plot.plotted) return h.div.class(CHART).attr("aria-hidden", "true");
  if (!options.lines.some(({ points }) => hasPoints(points)))
    return h.div
      .class(
        "flex items-center justify-center border-t border-dashed border-border/60 text-xs text-muted-foreground",
        CHART,
      )
      .children("No data");
  return Sparkline(h, {
    lines: options.lines,
    max: options.max,
    fits: options.fits === true,
    seconds,
    end: plot.end,
    live: plot.live,
    lagMs: LAG_MS,
    stepMs: plot.stepMs,
    stamp: STAMPS[plot.range],
    label: `${options.label} over ${words}`,
    className: CHART,
  });
};

const StatCard = <
  const D extends View.Children<typeof UsageMessage.Type>,
  const V extends View.Children<typeof UsageMessage.Type>,
  const C extends View.Children<typeof UsageMessage.Type>,
>(
  h: H,
  options: {
    readonly label: string;
    readonly detail: D;
    readonly warning?: string | undefined;
    readonly flat: boolean;
    readonly value: V;
    readonly chart: C;
  },
) => {
  const { flat } = options;
  return (
    flat
      ? h.div.class("flex min-w-0 flex-col bg-card tabular-nums")
      : Card(h, "min-w-0 tabular-nums")
  )
    .key(options.label)
    .children(
      h.div
        .class(
          "flex justify-between gap-1 px-4 text-xs text-muted-foreground",
          flat ? "items-baseline pt-2.5" : "items-center pt-2",
        )
        .children(
          h.span.class("shrink-0", flat && "text-foreground/80").children(options.label),
          h.span.class("truncate text-2xs", options.warning ?? "").children(options.detail),
        ),
      h.div
        .class(
          "px-4 font-semibold tracking-tight whitespace-nowrap",
          flat ? "pt-0.5 pb-1 text-lg" : "text-base @xl:text-lg",
        )
        .children(options.value),
      h.div.class("mt-auto").children(options.chart),
    );
};

const Transfer = (
  h: H,
  options: {
    readonly label: string;
    readonly lines: ReadonlyArray<ChartLine>;
    readonly values: ReadonlyArray<number | null>;
    readonly note: string | undefined;
  },
) => {
  const { label, lines, values, note } = options;
  const known = values.filter((value) => value !== null);
  const total = known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
  if (total === null && note === undefined)
    return h.span.class("flex h-6 items-center").children("–");
  return InfoPopover(h, {
    key: `transfer-${label}`,
    props: { align: "start" },
    view: (popover) =>
      h.div.class("contents").children(
        popover
          .trigger({ element: PlainButton(h), openOnHover: true, delay: 350 })
          // The hit zone grows sideways and up into the label row, never down over the chart.
          .class(
            "relative -mx-1 flex h-6 w-fit items-center gap-1 rounded-md px-1 focus-ring transition-colors after:absolute after:-inset-x-1.5 after:-top-1.5 after:bottom-0 hover:bg-accent/60 pointer-coarse:after:-top-5",
          )
          .children(
            h.span.class("sr-only").children(`${label} breakdown, `),
            total === null ? "–" : formatRate(total),
            Icon(h, "chevronDown", "size-3 text-muted-foreground"),
          ),
        popover.portal(h.div)?.children(
          popover.positioner(h.div.class(INFO_POSITIONER)).children(
            popover
              .popup(h.div.class(cn(INFO_POPUP.note, "gap-2")))
              .attr("aria-label", `${label} breakdown`)
              .children(
                h.dl
                  .class("grid grid-cols-label-value gap-x-4 gap-y-1 text-xs tabular-nums")
                  .children(
                    lines.map((line, index) => {
                      const value = values[index] ?? null;
                      return h.div
                        .key(line.key)
                        .class("contents")
                        .children(
                          h.dt
                            .class("flex items-center gap-1.5 text-muted-foreground")
                            .children(
                              h.span
                                .class("size-2 rounded-xs", TONE[line.tone])
                                .attr("aria-hidden", "true"),
                              line.label,
                            ),
                          h.dd
                            .class("text-right font-mono")
                            .children(value === null ? "–" : formatFigure(line.figure, value)),
                        );
                    }),
                  ),
                note === undefined
                  ? null
                  : h.p.class("border-t pt-2 text-xs text-muted-foreground").children(note),
              ),
          ),
        ),
      ),
  });
};

/**
 * What the current run has sent and received. A server on the host's network reports no counters,
 * so nothing at all reads as unknown rather than as a silent server.
 */
const sentOf = (h: H, sample: Runtime.MetricSample | undefined) => {
  const rx = sample?.rxBytesTotal ?? 0;
  const tx = sample?.txBytesTotal ?? 0;
  if (rx + tx === 0) return { detail: ["in + out"], note: undefined };
  return {
    detail: [
      // On a narrow card the word wraps onto a line the row never shows, and the figure stays whole.
      h.span
        .class("flex h-lh flex-wrap justify-end overflow-hidden")
        .children(
          h.span.children(Bytes.format(rx + tx)),
          h.span.class("whitespace-pre").children(" total"),
        ),
    ],
    note: `Since start: ${Bytes.format(rx)} in, ${Bytes.format(tx)} out`,
  };
};

const diskDetails = (disk: typeof MeasureDisk.success.Type | undefined, stat: Stat | undefined) => {
  if (disk === "incomplete")
    return {
      space: "Partial scan",
      tone: "text-warning-foreground",
      detail: "Disk scan incomplete. Check Volumes.",
    };
  if (disk == null || disk.volumes === 0 || stat === undefined)
    return { space: undefined, tone: undefined, detail: undefined };
  return {
    space: formatPair(stat.value, Bytes.format(disk.cap)),
    tone: usageTone(stat.part),
    detail: `${stat.value} ${stat.of} used`,
  };
};

const NoticeText = (h: H, notice: UsageNotice, words: string) => {
  switch (notice.kind) {
    case "loading":
      return h.span
        .class(
          "inline-flex animate-grace-in items-center gap-1.5 opacity-0 motion-reduce:opacity-100",
        )
        .children(Spinner(h), "Loading metrics");
    case "waiting":
      return h.span("Waiting for live readings");
    case "stale":
      return h.span(
        "Readings paused. Last sample at ",
        h.time.attr("datetime", DateTime.formatIso(notice.at)).children(
          DateTime.formatLocal(notice.at, {
            locale: "en-GB",
            timeStyle: "medium",
            hourCycle: "h23",
          }),
        ),
        ".",
      );
    case "empty":
      return h.span(`No usage data for ${words}`);
  }
};

const IdleUsage = <const N extends View.Children<typeof UsageMessage.Type>>(
  h: H,
  options: {
    readonly unit: Catalog.Unit;
    readonly notice: N;
    readonly space: string | undefined;
    readonly tone: string | undefined;
    readonly flat: boolean;
  },
) => {
  const { unit, space, flat } = options;
  const fact = (label: string, value: string, tone?: string) =>
    h.div
      .key(label)
      .children(
        h.dt.class("text-muted-foreground").children(label),
        h.dd.class(tone ?? "").children(value),
      );
  return (flat ? h.div.class("flex") : Card(h, "flex-row"))
    .key("idle")
    .class("flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-xs tabular-nums")
    .children(
      options.notice,
      h.dl
        .class("flex flex-1 justify-between gap-2 @xl:flex-none @xl:gap-6")
        .children(
          fact("CPU limit", cores(cpuCap(unit))),
          fact("Memory limit", Bytes.format(memoryCap(unit))),
          space === undefined ? null : fact("Disk used", space, options.tone),
        ),
    );
};

const rateLine = (
  key: string,
  label: string,
  tone: ChartLine["tone"],
  points: ChartLine["points"],
): ChartLine => ({ key, label, tone, points, figure: { kind: "rate" } });

const Cards = (
  h: H,
  options: {
    readonly unit: Catalog.Unit;
    readonly current: ReturnType<typeof currentOf>;
    readonly points: MetricPoints;
    readonly plot: Plot;
    readonly notice: UsageNotice | null;
    readonly disk: typeof MeasureDisk.success.Type | undefined;
    readonly flat: boolean;
  },
) => {
  const { unit, current, points, plot, notice, disk, flat } = options;
  const cpus = cpuCap(unit);
  const memory = memoryCap(unit);
  const [cpu, ram, storage] = statsOf(
    unit,
    current?.sample,
    disk === undefined || disk === "incomplete" ? null : disk,
  );
  const { space, tone, detail } = diskDetails(disk, storage);
  const words = notice === null ? null : NoticeText(h, notice, RANGES[plot.range].words);
  if (!plot.plotted && !isActive(unit))
    return IdleUsage(h, {
      unit,
      space,
      tone,
      flat,
      notice: [
        words === null
          ? null
          : h.span
              .class("mr-auto w-full text-muted-foreground @xl:w-auto")
              .attr("role", "status")
              .children(words),
      ],
    });
  const network = [rateLine("rx", "In", 3, points.rx), rateLine("tx", "Out", 4, points.tx)];
  const io = [
    rateLine("read", "Read", 5, points.read),
    rateLine("write", "Write", 1, points.write),
  ];
  const sent = sentOf(h, current?.sample);
  const live = current?.values;
  const figure = (stat: Stat | undefined) =>
    h.span.class(usageTone(stat?.part ?? 0) ?? "").children(stat?.value ?? "–");
  return h.div
    .key("cards")
    .class("relative")
    .children(
      h.div
        .class(
          flat
            ? "grid grid-cols-2 gap-px bg-border"
            : "grid grid-cols-2 gap-2 @2xl:grid-cols-4 @2xl:gap-3",
        )
        .children(
          StatCard(h, {
            label: "CPU",
            detail: [cores(cpus)],
            flat,
            value: [figure(cpu)],
            chart: [
              Chart(h, plot, {
                label: "CPU usage",
                max: cpus,
                lines: [
                  {
                    key: "cpu",
                    label: "CPU",
                    tone: 1,
                    points: points.cpuCores,
                    figure: { kind: "cores", of: cpus },
                  },
                ],
              }),
            ],
          }),
          StatCard(h, {
            label: "Memory",
            detail: [Bytes.format(memory)],
            flat,
            value: [figure(ram)],
            chart: [
              Chart(h, plot, {
                label: "Memory usage",
                max: memory,
                lines: [
                  {
                    key: "memory",
                    label: "Memory",
                    tone: 2,
                    points: points.memoryBytes,
                    figure: { kind: "memory", of: memory },
                  },
                ],
              }),
            ],
          }),
          StatCard(h, {
            label: "Network",
            detail: sent.detail,
            flat,
            value: [
              Transfer(h, {
                label: "Network",
                lines: network,
                values: [live?.rx ?? null, live?.tx ?? null],
                note: sent.note,
              }),
            ],
            chart: [
              Chart(h, plot, {
                label: "Network I/O",
                lines: network,
                max: 10 * Bytes.KiB,
                fits: true,
              }),
            ],
          }),
          StatCard(h, {
            label: "Disk I/O",
            detail: [space ?? "read + write"],
            warning: tone,
            flat,
            value: [
              Transfer(h, {
                label: "Disk",
                lines: io,
                values: [live?.read ?? null, live?.write ?? null],
                note: detail,
              }),
            ],
            chart: [Chart(h, plot, { label: "Disk I/O", lines: io, max: 0, fits: true })],
          }),
        ),
      words === null
        ? null
        : h.p
            .class(
              "text-xs text-muted-foreground",
              !plot.plotted
                ? "pointer-events-none absolute inset-x-0 bottom-0 flex h-10 items-center justify-center px-2 text-center"
                : flat
                  ? "border-t border-border px-4 py-2"
                  : "px-1 pt-2",
            )
            .attr("role", "status")
            .children(h.span.class("rounded-md bg-card px-2 py-1").children(words)),
    );
};

const UsagePanelNoDeps = Html.component({
  name: "UsagePanel",
  props: Schema.Struct({
    unit: Catalog.Unit,
    range: Range,
    flat: Schema.Boolean,
    /** Whether the viewer reaches every volume the server mounts. */
    readsMounts: Schema.Boolean,
  }),
  model: Schema.Struct({
    now: Schema.NullOr(Schema.DateTimeUtc),
    /** The newest sample that no other has followed in time. */
    quietSince: Schema.NullOr(Schema.Finite),
  }),
  message: UsageMessage,
  queries: {
    metrics: { query: UnitMetrics, args: ({ props }) => ({ unitId: props.unit.id }) },
    disk: {
      query: MeasureDisk,
      args: ({ props: { unit, readsMounts } }) => ({
        projectId: unit.projectId,
        volumeIds:
          !readsMounts || unit.config === null
            ? []
            : unit.config.mounts.map(({ volumeId }) => volumeId),
      }),
    },
  },
}).make({
  init: () => ({ now: null, quietSince: null }),
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    WentQuiet: ($, { at }) => $.evolve({ quietSince: at }),
    ClickedRetry: ($) =>
      $.run(ReadMetricsAgain.make({ unitId: $.props.unit.id }).pipe(Command.asNoop)),
  },
  subscriptions: ({ props, queries }) => {
    const newest = newestAt(retainedQueryValue(queries.metrics), props.unit);
    return [
      Subscription.make(
        "ticks",
        Stream.map(ticks, (now) => UsageMessage.Ticked({ now })),
      ),
      ...(newest === null
        ? []
        : [
            Subscription.make(
              `quiet:${newest}`,
              Stream.fromEffect(
                Effect.as(Effect.sleep(STALE), UsageMessage.WentQuiet({ at: newest })),
              ),
            ),
          ]),
    ];
  },
  view: (h, model) => {
    const { unit, range, flat } = h.props;
    const { metrics: read } = h.queries;
    const metrics = retainedQueryValue(read);
    const active = isActive(unit);
    const latest = currentOf(metrics?.samples ?? [], active ? unit.runtime.runId : null);
    const newest = newestAt(metrics, unit);
    const fresh = newest !== null && newest !== model.quietSince;
    const current = fresh ? latest : undefined;
    const end = fresh
      ? newest
      : model.now === null
        ? (newest ?? 0)
        : DateTime.toEpochMillis(model.now);
    const { seconds, points: count } = RANGES[range];
    const marginMs = LAG_MS + 10_000;
    const plotEnd = range === "1m" ? end : alignedEnd(range, end);
    const points = pointsOf(
      metrics === null || end === 0
        ? []
        : readingsOf(metrics, plotEnd - seconds * 1000 - (range === "1m" ? marginMs : 0)),
      range,
      end,
      marginMs,
    );
    const plot: Plot = {
      range,
      stepMs:
        range === "1m" ? (metrics?.samples.at(-1)?.intervalMs ?? 2000) : (seconds * 1000) / count,
      plotted: Object.values(points).some(hasPoints),
      end: plotEnd,
      live: range === "1m" && current !== undefined,
    };
    const failed = AsyncResult.isFailure(read);
    return h.section
      .class(flat ? FRAME : "flex flex-col gap-3")
      .attr("aria-label", "Usage")
      .children(
        Cards(h, {
          unit,
          current,
          points,
          plot,
          flat,
          disk: h.props.readsMounts ? retainedQueryValue(h.queries.disk) : null,
          notice: usageNoticeOf({
            loaded: metrics !== null,
            failed,
            active,
            latest: latest?.sample.sampledAt,
            fresh,
            plotted: plot.plotted,
          }),
        }),
        failed
          ? h.div
              .key("failed")
              .class(flat ? "border-t border-border px-4 py-2.5" : "contents")
              .children(
                ProblemBanner(h, {
                  title: "Could not load metrics",
                  raised: false,
                  error: read.cause,
                  retry: { onPress: UsageMessage.ClickedRetry(), pending: read.waiting },
                }),
              )
          : null,
      );
  },
});

export const UsagePanel = UsagePanelNoDeps.pipe(
  Component.provide([
    UnitMetrics.layer.pipe(Layer.provide(ServerClient.layer)),
    MeasureDisk.layerLive,
    ReadMetricsAgain.layer,
  ]),
);
