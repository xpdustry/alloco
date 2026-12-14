import { Bytes } from "@alloco/contract/pure";
import { ArrowDownUp, RotateCcw } from "lucide-react";
import type { ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useSampleHistory } from "../api/events.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { Button } from "../ui/shadcn/button.tsx";
import { Card } from "../ui/shadcn/card.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import type { DotTone } from "../ui/StatusDot.tsx";
import { formatDuration, useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { Bar, cores, cpuFigure, usageValueTone } from "../ui/Usage.tsx";
import { AddressLine, primaryAddress, useAddressRead } from "./Addresses.tsx";
import { cardOf } from "./card.ts";
import { RestartBadge } from "./RestartNeeded.tsx";
import { RunsWhat } from "./RunsWhat.tsx";
import {
  cpuCap,
  formatPair,
  formatRate,
  formatUptime,
  liveOf,
  memoryCap,
  totalRate,
  type Live,
  type Rate,
} from "./telemetry.ts";
import { isActive, isRunning, KindTile, StateBadge } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const percent = (part: number) => `${Math.round(part * 100)}%`;

export function Meter({
  metric,
  unit,
  live,
  compact = false,
}: {
  readonly metric: "cpu" | "memory";
  readonly unit: Unit;
  readonly live: Live;
  readonly compact?: boolean;
}) {
  const part = live[metric];
  const sample = live.sample;
  const cpu = metric === "cpu";
  const label = cpu ? "CPU" : "Memory";
  const cap = cpu ? cores(cpuCap(unit)) : Bytes.format(memoryCap(unit));
  const detail =
    sample === undefined
      ? `${cap} cap`
      : cpu
        ? `${cpuFigure(sample.cpuCores)} / ${cap}`
        : formatPair(Bytes.format(sample.memoryBytes), cap);
  const value = part === undefined ? "–" : percent(part);
  const tone = part === undefined ? "text-muted-foreground" : usageValueTone(part);
  return (
    <div className="pointer-events-none flex min-w-0 flex-col gap-1">
      <span className="flex items-center justify-between gap-1 text-xs">
        <span className={compact ? "sr-only" : "text-muted-foreground"}>{label}</span>
        <span className={cn("shrink-0 font-mono", compact && "@4xl:min-w-7", tone)}>
          {part === undefined && compact ? (
            <>
              <span aria-hidden>{value}</span>
              <span className="sr-only">
                {isActive(unit.observedState) ? "No reading yet" : "Off"}
              </span>
            </>
          ) : (
            value
          )}
        </span>
        {compact ? (
          <span className="hidden min-w-0 flex-1 truncate text-right text-2xs text-muted-foreground tabular-nums @4xl:block">
            {detail}
          </span>
        ) : null}
      </span>
      <Bar
        part={part ?? 0}
        quiet={part !== undefined || !isActive(unit.observedState)}
        className="h-1 bg-foreground/15"
      />
      {compact ? null : <span className="truncate text-2xs text-muted-foreground">{detail}</span>}
    </div>
  );
}

export function NetworkRate({
  name,
  rate,
  inTable = false,
  children,
}: {
  readonly name: string;
  readonly rate: Rate | null;
  readonly inTable?: boolean;
  readonly children?: ReactNode;
}) {
  if (rate === null) {
    return children ?? <span className="font-mono leading-5 text-muted-foreground">–</span>;
  }
  const [value, unit] = formatRate(totalRate(rate)).split(" ");
  const label = `Network traffic for ${name}`;
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={500}
        className={cn(
          "relative z-10 inline-flex h-6 shrink-0 items-center gap-1 rounded align-top text-xs whitespace-nowrap text-muted-foreground focus-ring hover:text-foreground aria-expanded:text-foreground",
          inTable ? "-my-0.5" : "-my-1",
          children && "-my-2 h-10",
        )}
      >
        <span className="sr-only">{label}, </span>
        {children ?? (
          <>
            {inTable ? null : <ArrowDownUp aria-hidden className="size-3.5" />}
            <span className="flex items-center gap-1">
              <span className="font-mono text-foreground">{value}</span> {unit}
            </span>
          </>
        )}
      </PopoverTrigger>
      <PopoverContent aria-label={label} align="end" className="w-fit px-3 py-2">
        <dl className="grid grid-cols-label-value gap-x-4 gap-y-1 text-xs">
          <dt className="text-muted-foreground">In</dt>
          <dd className="text-right font-mono">{formatRate(rate.rxBytesPerSec)}</dd>
          <dt className="text-muted-foreground">Out</dt>
          <dd className="text-right font-mono">{formatRate(rate.txBytesPerSec)}</dd>
        </dl>
      </PopoverContent>
    </Popover>
  );
}

function Uptime({ startedAt }: { readonly startedAt: string }) {
  const now = useNow();
  return (
    <time
      dateTime={startedAt}
      className="shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums"
    >
      <span aria-hidden>{formatUptime(startedAt, now)}</span>
      <span className="sr-only">for {formatDuration(startedAt, now)}</span>
    </time>
  );
}

export function ServerStatus({
  unit,
  className,
}: {
  readonly unit: Unit;
  readonly className?: string;
}) {
  return (
    <div className={cn("pointer-events-none flex flex-col items-end gap-1", className)}>
      <StateBadge unit={unit} />
      {isRunning(unit) && unit.runtime.startedAt !== null ? (
        <Uptime startedAt={unit.runtime.startedAt} />
      ) : null}
    </div>
  );
}

const FRAME: Partial<Record<DotTone, string>> = {
  idle: "bg-transparent ring-0 outline-1 -outline-offset-1 outline-foreground/20 outline-dashed hover:outline-foreground/35",
  danger: "ring-destructive/40 hover:ring-destructive/60",
  warn: "ring-warning/40 hover:ring-warning/60",
};

export function ServerAddress({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const network = useCapability({ action: "network.read", targets: { scope: `unit:${unit.id}` } });
  const { addresses, loading, failure } = useAddressRead(unit, network.allowed);
  if (network.state === "checking" || loading) {
    return (
      <span aria-busy className="my-1 block h-4 w-32 max-w-full rounded bg-muted">
        <span className="sr-only">Loading address</span>
      </span>
    );
  }
  const problem = network.state === "failed" ? network : failure;
  if (problem !== null) {
    return (
      <Button
        variant="ghost"
        size="xs"
        className="relative z-10 text-warning-foreground"
        aria-label={`Retry address for ${unit.name}`}
        onClick={problem.retry}
      >
        <RotateCcw />
        Retry address
      </Button>
    );
  }
  const first = primaryAddress(addresses);
  const extra =
    addresses.filter((address) => first?.kind === "inside" || address.kind !== "inside").length - 1;
  return (
    <div className="flex min-h-6 min-w-0 items-center gap-2 text-xs">
      {first === undefined ? null : <AddressLine key={first.text} address={first} />}
      {network.allowed && extra > 0 ? (
        <Tooltip content="View all addresses">
          <Link
            to={paths.server(org, unit.id, "network")}
            aria-label={`View all addresses for ${unit.name}`}
            className="relative z-10 flex h-6 min-w-6 items-center justify-center rounded-md text-muted-foreground focus-ring hover:bg-muted hover:text-foreground"
          >
            +{extra}
          </Link>
        </Tooltip>
      ) : null}
    </div>
  );
}

function ServerName({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  return (
    <div className="min-w-0 flex-1">
      <Link
        to={paths.server(org, unit.id)}
        className="block min-w-0 text-base leading-5 font-semibold wrap-anywhere outline-none after:absolute after:inset-0 after:z-1 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
      >
        {unit.name}
      </Link>
      <div className="mt-1 flex min-w-0 gap-x-2 text-xs text-muted-foreground">
        <RunsWhat unit={unit} className="pointer-events-none" />
      </div>
    </div>
  );
}

export function ServerNote({ note }: { readonly note: string }) {
  return <p className="line-clamp-3 text-xs wrap-anywhere text-muted-foreground">{note}</p>;
}

export function ServerCard({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const view = cardOf(unit);
  const off = view.tone === "idle";
  const live = liveOf(unit, useSampleHistory(unit.id));
  const restart = unit.config?.pendingRestart === true;
  return (
    <Card
      className={cn(
        "relative gap-1.5 px-4 py-3 transition-colors hover:ring-foreground/20",
        view.highlight,
        FRAME[view.tone],
      )}
    >
      <div className={cn("flex min-w-0 items-start gap-2.5", off && "text-muted-foreground")}>
        <KindTile unit={unit} className={cn(off && "opacity-60 grayscale")} />
        <ServerName org={org} unit={unit} />
        <ServerStatus unit={unit} />
      </div>
      {view.note === null ? (
        <div className="grid grid-cols-2 gap-4 tabular-nums">
          <Meter metric="cpu" unit={unit} live={live} />
          <Meter metric="memory" unit={unit} live={live} />
        </div>
      ) : (
        <ServerNote note={view.note} />
      )}
      <div className="mt-auto flex min-h-6 min-w-0 items-center justify-between gap-3">
        <ServerAddress org={org} unit={unit} />
        {restart ? (
          <RestartBadge unit={unit} className="pointer-events-none" />
        ) : isRunning(unit) && live.rate !== null ? (
          <NetworkRate name={unit.name} rate={live.rate} />
        ) : null}
      </div>
    </Card>
  );
}
