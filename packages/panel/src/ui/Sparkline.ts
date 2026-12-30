import { Bytes } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";

import { drawChart } from "./sparklineDrawing.ts";

/** How a line's readout writes a value. */
const Figure = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("cores"), of: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal("memory"), of: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal("rate") }),
]);
type Figure = typeof Figure.Type;

const ChartLine = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  tone: Schema.Literals([1, 2, 3, 4, 5]),
  figure: Figure,
  points: Schema.Array(Schema.Struct({ at: Schema.Finite, value: Schema.NullOr(Schema.Finite) })),
});
export type ChartLine = typeof ChartLine.Type;

const Stamp = Schema.Literals(["seconds", "minutes"]);
type Stamp = typeof Stamp.Type;

const ChartArgs = {
  lines: Schema.Array(ChartLine),
  max: Schema.Finite,
  fits: Schema.Boolean,
  seconds: Schema.Finite,
  end: Schema.Finite,
  live: Schema.Boolean,
  lagMs: Schema.Finite,
  stepMs: Schema.Finite,
  stamp: Stamp,
};
const Args = Schema.Struct(ChartArgs);
type Args = typeof Args.Type;

export const formatFigure = (figure: Figure, value: number) => {
  if (figure.kind === "rate") return `${Bytes.format(value)}/s`;
  const part = Math.round((value / figure.of) * 100);
  return figure.kind === "cores"
    ? `${value.toFixed(2)} cores (${part}%)`
    : `${Bytes.format(value, 2)} (${part}%)`;
};

const stampOf = (stamp: Stamp) => {
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    ...(stamp === "seconds" ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  });
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
  return (at: number) => {
    const date = day.format(at);
    return date === day.format(DateTime.toEpochMillis(DateTime.nowUnsafe()))
      ? time.format(at)
      : `${date} ${time.format(at)}`;
  };
};

const chartOf = ({ lines, stamp, ...rest }: Args) => ({
  ...rest,
  stamp: stampOf(stamp),
  lines: lines.map(({ figure, ...line }) => ({
    ...line,
    format: (value: number) => formatFigure(figure, value),
  })),
});

const DrawChart = Mount.makeStream(
  "DrawChart",
  { args: ChartArgs },
  (root: HTMLElement, args, changes) =>
    Stream.unwrap(
      Effect.map(
        Effect.acquireRelease(
          Effect.sync(() => drawChart(root, chartOf(args))),
          (chart) => Effect.sync(chart.stop),
        ),
        (chart) =>
          Stream.concat(
            Stream.drain(
              Stream.tap(changes, (next) => Effect.sync(() => chart.update(chartOf(next)))),
            ),
            Stream.never,
          ),
      ),
    ),
);

export const Sparkline = <M>(
  h: Html.H<M>,
  options: Args & { readonly label: string; readonly className: string },
) => {
  const { label, className, ...args } = options;
  return h.div
    .class("relative touch-pan-y touch-pinch-zoom overflow-hidden select-none", className)
    .attrs({ "data-slot": "chart", role: "img", "aria-label": label })
    .onMount(DrawChart(args));
};
