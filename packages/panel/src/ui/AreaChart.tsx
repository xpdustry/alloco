import { useId } from "react";
import {
  Area,
  AreaChart as Chart,
  CartesianGrid,
  ReferenceArea,
  ReferenceLine,
  XAxis,
  YAxis,
} from "recharts";

import { cn } from "./cn.ts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "./shadcn/chart.tsx";

type Tone = 1 | 2 | 3 | 4 | 5;

export interface Series {
  readonly key: string;
  readonly label: string;
  readonly values: ReadonlyArray<number | null>;
  readonly tone: Tone;
  readonly axis?: "left" | "right";
  readonly format: (value: number) => string;
  readonly of?: number;
}

export interface Axis {
  readonly max: number;
  readonly format: (value: number) => string;
  readonly tone?: Tone | undefined;
}

const DAY = 86_400;

const timesOf = (count: number, seconds: number, endAtMs: number): ReadonlyArray<number> => {
  const step = (seconds * 1000) / Math.max(1, count);
  return Array.from({ length: count }, (_, index) => endAtMs - (count - 1 - index) * step);
};

interface Gap {
  readonly start: number;
  readonly end: number;
}

const gapsOf = (columns: ReadonlyArray<ReadonlyArray<number | null>>): ReadonlyArray<Gap> => {
  const length = Math.max(0, ...columns.map((column) => column.length));
  const gaps: Gap[] = [];
  let start: number | null = null;
  for (let index = 0; index <= length; index += 1) {
    const empty = index < length && columns.every((column) => (column[index] ?? null) === null);
    if (empty && start === null) start = index;
    if (!empty && start !== null) {
      gaps.push({ start, end: index - 1 });
      start = null;
    }
  }
  return gaps;
};

const spanOf = (gap: Gap, times: ReadonlyArray<number>) => ({
  from: times[Math.max(0, gap.start - 1)] ?? 0,
  to: times[Math.min(times.length - 1, gap.end + 1)] ?? 0,
  opens: gap.start > 0,
  closes: gap.end < times.length - 1,
});

const isolatedOf = (values: ReadonlyArray<number | null>): ReadonlyArray<boolean> =>
  values.map(
    (value, index) =>
      value !== null &&
      (values[index - 1] ?? null) === null &&
      (values[index + 1] ?? null) === null,
  );

const withShare =
  (format: (value: number) => string, max: number) =>
  (value: number): string =>
    max > 0 ? `${format(value)} (${Math.round((value / max) * 100)}%)` : format(value);

const clockOf = (seconds: number, timeZone: string | undefined) =>
  new Intl.DateTimeFormat(
    "en-GB",
    seconds > DAY
      ? { day: "numeric", month: "short", timeZone }
      : {
          hour: "2-digit",
          minute: "2-digit",
          ...(seconds <= 120 ? { second: "2-digit" } : {}),
          hourCycle: "h23",
          timeZone,
        },
  );

const stampOf = (seconds: number, timeZone?: string) => {
  const time = clockOf(Math.min(seconds, DAY), timeZone);
  if (seconds <= DAY) return (at: number) => time.format(at);
  const day = clockOf(seconds, timeZone);
  return (at: number) => `${day.format(at)} ${time.format(at)}`;
};

interface Tick {
  readonly at: number;
  readonly label: string;
}

const timeTicks = (seconds: number, endAtMs: number, timeZone?: string): ReadonlyArray<Tick> => {
  const clock = clockOf(seconds, timeZone);
  const count = seconds > DAY ? Math.max(1, Math.round(seconds / DAY)) : 4;
  const step = (seconds * 1000) / count;
  const ats = Array.from({ length: count }, (_, index) => endAtMs - (count - 1 - index) * step);
  const labels = ats.map((at) => clock.format(at));
  return ats.map((at, index) => ({
    at,
    label: labels[index] === labels[index - 1] ? "" : (labels[index] ?? ""),
  }));
};

const colorOf = (key: string) => `var(--color-${key})`;

function Hatch({ id }: { readonly id: string }) {
  return (
    <pattern
      id={id}
      width="6"
      height="6"
      patternUnits="userSpaceOnUse"
      patternTransform="rotate(45)"
    >
      <line
        x1="0"
        y1="0"
        x2="0"
        y2="6"
        stroke="var(--muted-foreground)"
        strokeOpacity="0.14"
        strokeWidth="1.5"
      />
    </pattern>
  );
}

function Fill({ id, color }: { readonly id: string; readonly color: string }) {
  return (
    <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
      <stop offset="5%" stopColor={color} stopOpacity="0.35" />
      <stop offset="95%" stopColor={color} stopOpacity="0.02" />
    </linearGradient>
  );
}

const AXIS = { axisLine: false, tickLine: false, tickMargin: 6, fontSize: 11 } as const;

export function AreaChart({
  series,
  axis,
  rightAxis,
  seconds,
  endAtMs,
  label,
  className,
}: {
  readonly series: ReadonlyArray<Series>;
  readonly axis: Axis;
  readonly rightAxis?: Axis;
  readonly seconds: number;
  readonly endAtMs: number;
  readonly label: string;
  readonly className?: string;
}) {
  const id = `area${useId().replace(/[^\w-]/g, "")}`;
  const times = timesOf(series[0]?.values.length ?? 0, seconds, endAtMs);
  const rows = times.map((at, index) => ({
    at,
    ...Object.fromEntries(series.map((each) => [each.key, each.values[index] ?? null])),
  }));
  const ticks = timeTicks(seconds, endAtMs);
  const labels = new Map(ticks.map((tick) => [tick.at, tick.label]));
  const spans = gapsOf(series.map((each) => each.values)).map((gap) => spanOf(gap, times));
  const stamp = stampOf(seconds);
  const config: ChartConfig = Object.fromEntries(
    series.map((each) => [each.key, { label: each.label, color: `var(--chart-${each.tone})` }]),
  );
  const formats = new Map(
    series.map((each) => [
      each.key,
      each.of === undefined ? each.format : withShare(each.format, each.of),
    ]),
  );
  const order = series.map((each) => each.key);
  const valueAxis = (side: "left" | "right", { max, format, tone }: Axis) => (
    <YAxis
      {...AXIS}
      yAxisId={side}
      orientation={side}
      type="number"
      domain={[0, max]}
      ticks={[0, max / 2, max]}
      allowDataOverflow
      width="auto"
      tickFormatter={format}
      tick={tone === undefined ? true : { style: { fill: `var(--chart-${tone})` } }}
    />
  );
  return (
    <ChartContainer
      config={config}
      role="figure"
      aria-label={label}
      className={cn("aspect-auto w-full", className)}
    >
      <Chart data={rows} margin={{ top: 8, right: 2, bottom: 0, left: 2 }}>
        <defs>
          <Hatch id={`${id}-gap`} />
          {series.map((each) => (
            <Fill key={each.key} id={`${id}-${each.key}`} color={colorOf(each.key)} />
          ))}
        </defs>
        <CartesianGrid vertical={false} yAxisId="left" strokeDasharray="3 3" />
        <XAxis
          {...AXIS}
          dataKey="at"
          type="number"
          scale="linear"
          domain={[times[0] ?? endAtMs, endAtMs]}
          ticks={ticks.map((tick) => tick.at)}
          interval="equidistantPreserveEnd"
          minTickGap={12}
          tickFormatter={(at: number) => labels.get(at) ?? ""}
        />
        {valueAxis("left", axis)}
        {rightAxis === undefined ? null : valueAxis("right", rightAxis)}
        {spans.map((span) => (
          <ReferenceArea
            key={span.from}
            yAxisId="left"
            x1={span.from}
            x2={span.to}
            fill={`url(#${id}-gap)`}
            fillOpacity={1}
            stroke="none"
            ifOverflow="hidden"
          />
        ))}
        {spans.flatMap((span) =>
          [span.opens ? span.from : null, span.closes ? span.to : null]
            .filter((at) => at !== null)
            .map((at) => (
              <ReferenceLine
                key={`${span.from}-${at}`}
                yAxisId="left"
                x={at}
                stroke="var(--muted-foreground)"
                strokeOpacity={0.25}
                strokeDasharray="2 3"
              />
            )),
        )}
        {series.toReversed().map((each) => {
          const isolated = isolatedOf(each.values);
          const color = colorOf(each.key);
          return (
            <Area
              key={each.key}
              dataKey={each.key}
              name={each.label}
              yAxisId={each.axis ?? "left"}
              type="monotone"
              connectNulls={false}
              isAnimationActive={false}
              stroke={color}
              strokeWidth={1.5}
              fill={`url(#${id}-${each.key})`}
              dot={(dot) =>
                isolated[dot.index] === true && dot.cx !== undefined && dot.cy !== undefined ? (
                  <circle key={dot.index} cx={dot.cx} cy={dot.cy} r={2.5} fill={color} />
                ) : null
              }
              activeDot={{ r: 3.5, fill: color, stroke: "var(--card)", strokeWidth: 2 }}
            />
          );
        })}
        <ChartTooltip
          filterNull={false}
          animationDuration={120}
          animationEasing="ease-out"
          cursor={{ strokeDasharray: "3 3", strokeWidth: 1 }}
          content={(props) => (
            <ChartTooltipContent
              active={props.active}
              // Recharts applies itemSorter only in its default tooltip content.
              payload={props.payload.toSorted(
                (a, b) => order.indexOf(String(a.dataKey)) - order.indexOf(String(b.dataKey)),
              )}
              label={props.label}
              labelFormatter={(at) => (typeof at === "number" ? stamp(at) : null)}
              valueFormatter={(value, key) => formats.get(key)?.(value) ?? String(value)}
            />
          )}
        />
      </Chart>
    </ChartContainer>
  );
}
