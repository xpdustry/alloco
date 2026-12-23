import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { useLatestSamples } from "../api/events.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Popover, PopoverContent, PopoverTrigger, PopoverTitle } from "../ui/shadcn/popover.tsx";
import { Tooltip as Root, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import {
  amountOf,
  amountWithUnit,
  boundOf,
  type Bar,
  type Resource,
  type ResourceSummary,
  usedOf,
} from "./usage.ts";

export const RESOURCE_WORD: Readonly<Record<Resource, string>> = {
  cpu: "CPU",
  memory: "Memory",
  disk: "Disk",
};

const RESOURCE_ICON: Readonly<Record<Resource, IconName>> = {
  cpu: "cpu",
  memory: "memory",
  disk: "disk",
};

const INKS = [
  { solid: "bg-chart-2", light: "bg-chart-2/40" },
  { solid: "bg-chart-5", light: "bg-chart-5/40" },
  { solid: "bg-chart-4", light: "bg-chart-4/40" },
  { solid: "bg-chart-1", light: "bg-chart-1/40" },
  { solid: "bg-chart-3", light: "bg-chart-3/40" },
  { solid: "bg-tone-database", light: "bg-tone-database/40" },
] as const;

/** Shares of the bar wide enough to print a project's name in, on wide screens and on phones. */
const MIN_LABELLED = 0.09;
const MIN_LABELLED_PHONE = 0.2;

const OTHER_INK = { solid: "bg-muted-foreground/60", light: "bg-muted-foreground/30" } as const;

export type Ink = (typeof INKS)[number];

export const inkAt = (index: number): Ink => INKS[index % INKS.length] ?? INKS[0];

const percent = (share: number) => `${share * 100}%`;

type Samples = ReadonlyMap<string, Schemas["MetricSample"]>;

/** A resource's summary as of some readings: the bar's shape holds without any, what is used needs them. */
export type SummaryAt = (samples: Samples) => ResourceSummary;

const segmentAt = (summary: ResourceSummary, id: string) =>
  summary.bar.segments.find((segment) => segment.id === id);

/** A figure as of the latest reading, read here so a reading renders this alone. */
function Live({ read }: { readonly read: (samples: Samples) => string }) {
  return read(useLatestSamples());
}

function Figures({
  title,
  rows,
}: {
  readonly title: string;
  readonly rows: ReadonlyArray<readonly [string, ReactNode]>;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="font-medium">{title}</span>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 tabular-nums">
        {rows.map(([word, value]) => (
          <div key={word} className="contents">
            <dt className="opacity-70">{word}</dt>
            <dd className="text-right">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Hinted({
  label,
  hint,
  action,
  className,
  share,
  children,
}: {
  readonly label: string;
  readonly hint: ReactNode;
  /** Shown under the hint once pressed: a tooltip takes no pointer. */
  readonly action?: ReactNode;
  readonly className: string;
  readonly share: number;
  readonly children?: ReactNode;
}) {
  return (
    <Popover>
      <Root>
        <TooltipTrigger
          render={
            <PopoverTrigger
              type="button"
              aria-label={label}
              // A segment is as wide as its share. "View allocations" lists the same figures.
              data-touch-exempt="equivalent"
              className={cn(className, "focus-ring-inset")}
              style={{ width: percent(share) }}
            />
          }
        >
          {children}
        </TooltipTrigger>
        <TooltipContent>{hint}</TooltipContent>
      </Root>
      <PopoverContent size="note">
        {hint}
        {action}
      </PopoverContent>
    </Popover>
  );
}

interface ResourceBarProps {
  readonly org: string;
  readonly resource: Resource;
  readonly bar: Bar;
  readonly summaryAt: SummaryAt;
  readonly inkOf: (project: string) => Ink;
}

/** How much of a segment is used, and its name over it, the only part of the bar a reading moves. */
function SegmentFill({
  id,
  label,
  share,
  ink,
  summaryAt,
}: {
  readonly id: string;
  readonly label: string;
  readonly share: number;
  readonly ink: string;
  readonly summaryAt: SummaryAt;
}) {
  const fill = segmentAt(summaryAt(useLatestSamples()), id)?.fill ?? 0;
  return (
    <>
      <span className={cn("absolute inset-y-0 left-0", ink)} style={{ width: percent(fill) }} />
      {share > MIN_LABELLED ? (
        <span
          className={cn(
            "relative block truncate px-1.5 text-2xs leading-8 font-medium",
            fill >= 0.5 ? "text-primary-foreground/80" : "text-foreground/85",
            share <= MIN_LABELLED_PHONE && "max-sm:hidden",
          )}
        >
          {label}
        </span>
      ) : null}
    </>
  );
}

/** The same values as the chart, including slices that are too small to tap. */
export function ResourceBreakdown({ org, resource, bar, summaryAt, inkOf }: ResourceBarProps) {
  const title = RESOURCE_WORD[resource];
  const label = (
    <>
      <Icon name={RESOURCE_ICON[resource]} className="text-muted-foreground" />
      {title}
    </>
  );
  if (bar.segments.length === 0 && !bar.stopped) {
    return <span className="flex items-center gap-1.5">{label}</span>;
  }
  return (
    <Popover>
      <PopoverTrigger
        type="button"
        aria-label={`View ${title} allocations`}
        className="-my-1.5 flex min-h-10 items-center gap-1.5 rounded-md focus-ring hover:text-brand pointer-coarse:min-h-11"
      >
        {label}
        <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="start" className="overflow-y-auto p-3 text-xs">
        <PopoverTitle>{title} allocations</PopoverTitle>
        <table className="mt-1 text-right tabular-nums">
          <thead className="text-muted-foreground">
            <tr>
              <th className="py-2 text-left font-normal">Project</th>
              <th className="font-normal">Used</th>
              <th className="font-normal">{resource === "disk" ? "Allocated" : "Reserved"}</th>
            </tr>
          </thead>
          <tbody>
            {bar.segments.map((segment) => (
              <tr key={segment.id} className="border-t border-border/60 pointer-coarse:h-11">
                <th scope="row" className="py-2 text-left font-normal">
                  <span className="flex items-center gap-1.5 wrap-anywhere">
                    <span
                      aria-hidden
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        segment.other ? OTHER_INK.solid : inkOf(segment.id).solid,
                      )}
                    />
                    {segment.other ? (
                      segment.label
                    ) : (
                      <Link
                        to={paths.project(org, segment.id)}
                        className="touch-target relative rounded-sm focus-ring hover:underline"
                      >
                        {segment.label}
                      </Link>
                    )}
                  </span>
                </th>
                <td className="pl-2 whitespace-nowrap">
                  <Live
                    read={(samples) =>
                      usedOf(resource, segmentAt(summaryAt(samples), segment.id)?.fig.used ?? null)
                    }
                  />
                </td>
                <td className="pl-2 whitespace-nowrap">{amountOf(resource, segment.fig.active)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {bar.stopped > 0 && (
          <p className="border-t pt-2 text-muted-foreground">
            Stopped servers allocate {amountWithUnit(resource, bar.kept)}.
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function BudgetBar({ org, resource, bar, summaryAt, inkOf }: ResourceBarProps) {
  return (
    <div className="relative">
      <div
        className={cn(
          "flex h-8 w-full overflow-hidden rounded-md bg-muted/40 ring-1 ring-foreground/10 ring-inset",
          bar.over && "ring-destructive/60",
        )}
      >
        {bar.segments.map((segment) => {
          const ink = segment.other ? OTHER_INK : inkOf(segment.id);
          return (
            <Hinted
              key={segment.id}
              label={`${segment.label} ${RESOURCE_WORD[resource]} allocation`}
              share={segment.active}
              className={cn(
                "relative h-full shrink-0 overflow-hidden border-r border-card",
                ink.light,
              )}
              hint={
                <Figures
                  title={segment.label}
                  rows={[
                    [
                      "Used",
                      <Live
                        key="used"
                        read={(samples) => {
                          const used = segmentAt(summaryAt(samples), segment.id)?.fig.used ?? null;
                          return used === null ? "Unknown" : amountWithUnit(resource, used);
                        }}
                      />,
                    ],
                    [
                      resource === "disk" ? "Allocated" : "Reserved",
                      amountWithUnit(resource, segment.fig.active),
                    ],
                  ]}
                />
              }
              action={
                segment.other ? null : (
                  <Link
                    to={paths.project(org, segment.id)}
                    className="touch-target relative mt-1 w-fit rounded-sm text-brand focus-ring hover:underline"
                  >
                    Open project
                  </Link>
                )
              }
            >
              <SegmentFill
                id={segment.id}
                label={segment.label}
                share={segment.active}
                ink={ink.solid}
                summaryAt={summaryAt}
              />
            </Hinted>
          );
        })}
        {bar.stopped > 0 ? (
          <Hinted
            label={`Stopped servers ${RESOURCE_WORD[resource]} allocation`}
            share={bar.stopped}
            className="h-full shrink-0 bg-hatch"
            hint={`Stopped servers allocate ${amountWithUnit(resource, bar.kept)}`}
          />
        ) : null}
        {bar.open ? (
          <div
            aria-hidden
            className="h-full flex-1 bg-linear-to-r from-transparent to-muted-foreground/10"
          />
        ) : null}
      </div>
      {bar.mark === null ? null : (
        <div
          className={cn(
            "absolute -top-1 -bottom-1 w-0.5 rounded-full",
            bar.over ? "bg-destructive" : "bg-foreground/60",
          )}
          style={{ left: percent(bar.mark) }}
        />
      )}
    </div>
  );
}

function Legend({
  swatch,
  label,
  value,
}: {
  readonly swatch: string;
  readonly label: string;
  readonly value: ReactNode;
}) {
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <span aria-hidden className={cn("size-2.5 rounded-sm", swatch)} />
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums">{value}</span>
    </span>
  );
}

export function BarLegend({
  resource,
  summary,
  summaryAt,
}: {
  readonly resource: Resource;
  readonly summary: ResourceSummary;
  readonly summaryAt: SummaryAt;
}) {
  const free = summary.budget === null ? null : summary.budget - summary.held;
  return (
    <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-xs sm:flex sm:flex-wrap sm:gap-x-5">
      <Legend
        swatch="bg-foreground/85"
        label="Used"
        value={<Live read={(samples) => usedOf(resource, summaryAt(samples).used)} />}
      />
      {resource === "disk" ? null : (
        <Legend
          swatch="bg-foreground/30"
          label="Reserved"
          value={amountOf(resource, summary.held)}
        />
      )}
      <Legend
        swatch="bg-hatch ring-1 ring-foreground/20 ring-inset"
        label="Allocated"
        value={boundOf(resource, summary.allocated, summary.allocatedComplete)}
      />
      <Legend
        swatch="bg-muted ring-1 ring-foreground/10 ring-inset"
        label={free !== null && free < 0 ? "Over" : "Free"}
        value={free === null ? "Unlimited" : amountOf(resource, Math.abs(free))}
      />
    </div>
  );
}
