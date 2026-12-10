import { useState, type ReactNode } from "react";

import { dataOf } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Badge } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Tooltip as Root, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { RestartBadge } from "../units/RestartNeeded.tsx";
import { KindTile, StateBadge } from "../units/UnitState.tsx";
import {
  amountOf,
  amountWithUnit,
  boundOf,
  RESOURCES,
  sortRows,
  type Bar,
  type Fig,
  type Figs,
  type Resource,
  type ResourceSummary,
  type SortKey,
  usedOf,
} from "./usage.ts";
import type { ProjectUsage, ServerUsage } from "./useOrgUsage.ts";

export const RESOURCE_WORD: Readonly<Record<Resource, string>> = {
  cpu: "CPU",
  memory: "Memory",
  disk: "Disk",
};

export const RESOURCE_ICON: Readonly<Record<Resource, IconName>> = {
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

function Figures({
  title,
  rows,
}: {
  readonly title: string;
  readonly rows: ReadonlyArray<readonly [string, string]>;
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
  hint,
  className,
  share,
  children,
}: {
  readonly hint: ReactNode;
  readonly className: string;
  readonly share: number;
  readonly children?: ReactNode;
}) {
  return (
    <Root>
      <TooltipTrigger render={<div className={className} style={{ width: percent(share) }} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>{hint}</TooltipContent>
    </Root>
  );
}

export function BudgetBar({
  resource,
  bar,
  inkOf,
}: {
  readonly resource: Resource;
  readonly bar: Bar;
  readonly inkOf: (project: string) => Ink;
}) {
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
                      segment.fig.used === null
                        ? "Unknown"
                        : amountWithUnit(resource, segment.fig.used),
                    ],
                    ["Reserved", amountWithUnit(resource, segment.fig.active)],
                  ]}
                />
              }
            >
              <div
                className={cn("absolute inset-y-0 left-0", ink.solid)}
                style={{ width: percent(segment.fill) }}
              />
              {segment.active > MIN_LABELLED ? (
                <span
                  className={cn(
                    "relative block truncate px-1.5 text-2xs leading-8 font-medium",
                    segment.fill >= 0.5 ? "text-primary-foreground/80" : "text-foreground/85",
                    segment.active <= MIN_LABELLED_PHONE && "max-sm:hidden",
                  )}
                >
                  {segment.label}
                </span>
              ) : null}
            </Hinted>
          );
        })}
        {bar.stopped > 0 ? (
          <Hinted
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
  readonly value: string;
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
}: {
  readonly resource: Resource;
  readonly summary: ResourceSummary;
}) {
  const free = summary.budget === null ? null : summary.budget - summary.held;
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs">
      <Legend swatch="bg-foreground/85" label="Used" value={usedOf(resource, summary.used)} />
      {resource === "disk" ? null : (
        <Legend swatch="bg-foreground/30" label="Active" value={amountOf(resource, summary.held)} />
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

function Mini({
  resource,
  fig,
  label,
}: {
  readonly resource: Resource;
  readonly fig: Fig;
  readonly label: string;
}) {
  const used = fig.used ?? 0;
  const scale = Math.max(fig.allocated, used, Number.EPSILON);
  if (!fig.complete) {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-2xs text-muted-foreground md:hidden">{RESOURCE_WORD[resource]}</span>
        <span className="text-2xs text-muted-foreground md:text-right">Unknown</span>
        <span aria-hidden className="h-1.5 w-full rounded-full bg-muted/50" />
      </div>
    );
  }
  return (
    <Root>
      <TooltipTrigger render={<div className="flex min-w-0 flex-col gap-1" />}>
        <span className="text-2xs text-muted-foreground md:hidden">{RESOURCE_WORD[resource]}</span>
        <span className="truncate font-mono text-2xs whitespace-nowrap tabular-nums md:text-right">
          {amountOf(resource, fig.active)}
          <span className="text-muted-foreground"> / {amountOf(resource, fig.allocated)}</span>
        </span>
        <span aria-hidden className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted/50">
          <span
            className="h-full bg-foreground/85"
            style={{ width: percent(Math.min(used, fig.active) / scale) }}
          />
          <span
            className="h-full bg-foreground/25"
            style={{ width: percent(Math.max(0, fig.active - used) / scale) }}
          />
          <span
            className="h-full bg-hatch"
            style={{ width: percent((fig.allocated - fig.active) / scale) }}
          />
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <Figures
          title={`${label}, ${RESOURCE_WORD[resource].toLowerCase()}`}
          rows={[
            ["Used", fig.used === null ? "Unknown" : amountWithUnit(resource, fig.used)],
            ["Active", amountWithUnit(resource, fig.active)],
            ["Allocated", amountWithUnit(resource, fig.allocated)],
          ]}
        />
      </TooltipContent>
    </Root>
  );
}

function Minis({ figs, label }: { readonly figs: Figs; readonly label: string }) {
  return (
    <div className="grid grid-cols-3 gap-4 md:contents">
      {RESOURCES.map((resource) => (
        <Mini key={resource} resource={resource} fig={figs[resource]} label={label} />
      ))}
    </div>
  );
}

function WorkerMark({ server }: { readonly server: ServerUsage }) {
  if (server.workers.length > 0) {
    const steps = server.workers.map((worker) => `step ${worker.step + 1}`).join(", ");
    return (
      <Tooltip content={`Operation ${steps} is using this server's hold`}>
        <Badge tone="info">Running</Badge>
      </Tooltip>
    );
  }
  if (server.heldByOperation) {
    return (
      <Tooltip content="Held by operation">
        <Badge tone="info">Operation</Badge>
      </Tooltip>
    );
  }
  return null;
}

function ServerRow({ org, server }: { readonly org: string; readonly server: ServerUsage }) {
  return (
    <div className="grid items-center gap-x-4 gap-y-2 border-t border-border/60 px-4 py-2.5 md:grid-cols-holding">
      <div className="flex min-w-0 flex-wrap items-center gap-2 md:pl-7">
        <KindTile unit={server.unit} size="sm" />
        <Link
          to={paths.server(org, server.unit.id, "overview")}
          className="min-w-0 text-sm break-words hover:underline md:truncate"
        >
          {server.name}
        </Link>
        <span className="hidden gap-2 sm:inline-flex">
          <StateBadge unit={server.unit} />
          <RestartBadge unit={server.unit} />
        </span>
        <WorkerMark server={server} />
      </div>
      <Minis figs={server.figs} label={server.name} />
    </div>
  );
}

const RUNNING: Readonly<
  Record<ProjectUsage["servers"]["state"], (running: number, total: number) => string>
> = {
  loaded: (running, total) => `${running} of ${total} running`,
  empty: () => "No servers",
  loading: () => "Loading servers…",
  failed: () => "Could not load servers",
};

function ProjectFigures({ holding }: { readonly holding: ProjectUsage }) {
  return holding.servers.state === "failed" ? (
    <ProblemBanner
      className="md:col-span-3"
      title="Could not load servers"
      error={holding.servers.error}
      onRetry={holding.servers.retry}
    />
  ) : (
    <Minis figs={holding.figs} label={holding.name} />
  );
}

function ProjectRows({
  org,
  holding,
  ink,
  sort,
}: {
  readonly org: string;
  readonly holding: ProjectUsage;
  readonly ink: Ink;
  readonly sort: SortKey;
}) {
  const [open, setOpen] = useState(false);
  const servers = dataOf(holding.servers) ?? [];
  return (
    <li className="border-t border-border/60 first:border-t-0">
      <div className="grid items-center gap-x-4 gap-y-2 px-4 py-3 hover:bg-muted/30 md:grid-cols-holding">
        <button
          type="button"
          aria-expanded={open}
          className="flex min-w-0 items-center gap-2.5 rounded-sm text-left focus-ring"
          onClick={() => setOpen(!open)}
        >
          <Icon
            name="chevronRight"
            className={cn("text-muted-foreground transition-transform", open && "rotate-90")}
          />
          <span aria-hidden className={cn("size-2.5 shrink-0 rounded-sm", ink.solid)} />
          <span className="min-w-0">
            <span className="block text-sm font-medium break-words md:truncate">
              {holding.name}
            </span>
            <span className="block text-xs text-muted-foreground tabular-nums">
              {RUNNING[holding.servers.state](holding.running, servers.length)}
            </span>
          </span>
        </button>
        <ProjectFigures holding={holding} />
      </div>
      {open
        ? sortRows(servers, sort).map((server) => (
            <ServerRow key={server.unit.id} org={org} server={server} />
          ))
        : null}
      {open && holding.servers.state === "empty" ? (
        <p className="border-t border-border/60 py-3 pl-11 text-sm text-muted-foreground">
          No servers in this project.
        </p>
      ) : null}
    </li>
  );
}

export function ProjectList({
  org,
  holdings,
  inkOf,
  sort,
}: {
  readonly org: string;
  readonly holdings: ReadonlyArray<ProjectUsage>;
  readonly inkOf: (project: string) => Ink;
  readonly sort: SortKey;
}) {
  return (
    <>
      <div
        aria-hidden
        className="hidden grid-cols-holding gap-x-4 border-b px-4 py-2 text-xs text-muted-foreground md:grid"
      >
        <span className="pl-6">Project</span>
        {RESOURCES.map((resource) => (
          <span key={resource} className="flex items-center justify-between gap-2">
            <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-foreground">
              <Icon name={RESOURCE_ICON[resource]} className="size-3.5" />
              {RESOURCE_WORD[resource]}
            </span>
            <span className="min-w-0 truncate font-mono text-2xs">active / allocated</span>
          </span>
        ))}
      </div>
      <ul aria-label="By project">
        {sortRows(holdings, sort).map((holding) => (
          <ProjectRows
            key={holding.project.id}
            org={org}
            holding={holding}
            ink={inkOf(holding.project.id)}
            sort={sort}
          />
        ))}
      </ul>
    </>
  );
}
