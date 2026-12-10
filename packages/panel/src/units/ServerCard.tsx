import { Bytes } from "@alloco/contract/pure";
import { LoaderCircle, Play, RotateCcw, Square, X, type LucideIcon } from "lucide-react";

import { useCapability } from "../api/capabilities.ts";
import type { PowerVerb } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useSampleHistory } from "../api/events.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { Button } from "../ui/shadcn/button.tsx";
import { Card } from "../ui/shadcn/card.tsx";
import { useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { Bar, cores, cpuFigure, usageValueTone } from "../ui/Usage.tsx";
import { AddressLine, useAddresses } from "./Addresses.tsx";
import { cardOf, type CardAction, type CardView } from "./card.ts";
import { useUnitPower } from "./PowerControls.tsx";
import { RestartBadge } from "./RestartNeeded.tsx";
import { RunsWhat } from "./RunsWhat.tsx";
import {
  cpuCap,
  formatPair,
  formatRate,
  formatUptime,
  liveOf,
  memoryCap,
  type Live,
  type Rate,
} from "./telemetry.ts";
import { KindTile, StateBadge } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const percent = (part: number) => `${Math.round(part * 100)}%`;

function Meter({
  label,
  part,
  detail,
  tooltip,
}: {
  readonly label: string;
  readonly part: number | undefined;
  readonly detail: string;
  readonly tooltip: string | null;
}) {
  const body = (
    <div className="flex w-full min-w-0 flex-col gap-1.5">
      <Bar part={part ?? 0} className="h-1.5" />
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-2xs text-muted-foreground">{label}</span>
          <span
            className={cn(
              "font-mono text-xs font-medium",
              part === undefined ? "text-muted-foreground" : usageValueTone(part),
            )}
          >
            {part === undefined ? "–" : percent(part)}
          </span>
        </div>
        <span className="truncate font-mono text-2xs text-muted-foreground">{detail}</span>
      </div>
    </div>
  );
  if (tooltip === null) return body;
  return (
    <Tooltip content={tooltip} className="relative z-10 flex w-full min-w-0 flex-col">
      {body}
    </Tooltip>
  );
}

function Meters({ unit, live }: { readonly unit: Unit; readonly live: Live }) {
  const cpus = cpuCap(unit);
  const memory = memoryCap(unit);
  const sample = live.sample;
  return (
    <div className="grid min-h-13 grid-cols-2 gap-3.5 tabular-nums">
      <Meter
        label="CPU"
        part={live.cpu}
        detail={
          sample === undefined
            ? `${cores(cpus)} cap`
            : `${cpuFigure(sample.cpuCores)} / ${cores(cpus)}`
        }
        tooltip={sample === undefined ? null : `${cores(sample.cpuCores)} of ${cores(cpus)}`}
      />
      <Meter
        label="Memory"
        part={live.memory}
        detail={
          sample === undefined
            ? `${Bytes.format(memory)} cap`
            : formatPair(Bytes.format(sample.memoryBytes), Bytes.format(memory))
        }
        tooltip={
          sample === undefined
            ? null
            : `${Bytes.format(sample.memoryBytes)} of ${Bytes.format(memory)}`
        }
      />
    </div>
  );
}

export function Throughput({
  rate,
  className,
}: {
  readonly rate: Rate;
  readonly className?: string;
}) {
  return (
    <span className={cn("flex flex-wrap gap-x-3 font-mono tabular-nums", className)}>
      <span>
        <span aria-hidden>↓ </span>
        <span className="sr-only">In </span>
        {formatRate(rate.rxBytesPerSec)}
      </span>
      <span>
        <span aria-hidden>↑ </span>
        <span className="sr-only">Out </span>
        {formatRate(rate.txBytesPerSec)}
      </span>
    </span>
  );
}

function Uptime({ startedAt }: { readonly startedAt: string }) {
  const now = useNow();
  return <span className="shrink-0 whitespace-nowrap">{formatUptime(startedAt, now)}</span>;
}

const ICON: Readonly<Record<PowerVerb, LucideIcon>> = {
  start: Play,
  stop: Square,
  restart: RotateCcw,
  "cancel-wait": X,
};

function PowerAction({ unit, action }: { readonly unit: Unit; readonly action: CardAction }) {
  const gate = useCapability({ action: action.check, targets: { unit: unit.id } });
  return gate.allowed ? <PowerButton unit={unit} action={action} /> : null;
}

function PowerButton({ unit, action }: { readonly unit: Unit; readonly action: CardAction }) {
  const power = useUnitPower(unit.id, action.verb);
  const spinning = action.busy || power.pending;
  const Glyph = spinning ? LoaderCircle : ICON[action.verb];
  return (
    <Button
      variant={unit.observedState === "halted" ? "default" : "outline"}
      size="xs"
      className="relative z-10"
      disabled={action.busy || power.locked}
      aria-busy={power.pending || undefined}
      onClick={power.run}
    >
      <Glyph className={cn(spinning && "animate-spin motion-reduce:animate-none")} />
      {action.label}
    </Button>
  );
}

const FRAME: Readonly<Record<CardView["frame"], string>> = {
  off: "bg-transparent ring-0 outline-1 -outline-offset-1 outline-foreground/20 outline-dashed hover:outline-foreground/35",
  halted: "ring-destructive/40",
  on: "",
};

function Addresses({ unit }: { readonly unit: Unit }) {
  const network = useCapability({ action: "network.read", targets: { scope: `unit:${unit.id}` } });
  const addresses = useAddresses(unit, network.allowed);
  const extra = addresses.length - 2;
  return (
    <div className="flex min-h-11 flex-col gap-1 text-xs">
      {addresses.slice(0, 2).map((address) => (
        <AddressLine key={address.text} address={address} />
      ))}
      {extra > 0 ? <span className="pl-5 text-muted-foreground">+{extra} more</span> : null}
    </div>
  );
}

export function ServerCard({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const view = cardOf(unit);
  const off = view.frame === "off";
  const live = liveOf(unit, useSampleHistory(unit.id));
  const running = unit.observedState === "running";
  const restart = unit.config?.pendingRestart === true;
  return (
    <Card
      className={cn(
        "relative gap-3 p-4 transition-colors hover:ring-foreground/20",
        FRAME[view.frame],
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <KindTile unit={unit} className={cn(off && "opacity-60 grayscale")} />
        <div className="min-w-0 flex-1">
          <Link
            to={paths.server(org, unit.id)}
            className={cn(
              "block min-w-0 text-sm font-medium break-words outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/35 md:truncate",
              off && "text-muted-foreground",
            )}
          >
            {unit.name}
          </Link>
          <div className="flex min-w-0 gap-x-2 text-xs text-muted-foreground">
            <RunsWhat unit={unit} />
            {running && unit.runtime.startedAt !== null ? (
              <Uptime startedAt={unit.runtime.startedAt} />
            ) : null}
          </div>
        </div>
        <StateBadge unit={unit} className="shrink-0" />
      </div>
      <Addresses unit={unit} />
      <div className="mt-auto flex flex-col gap-3 border-t pt-3">
        {view.note === null ? (
          <Meters unit={unit} live={live} />
        ) : (
          <p
            className={cn(
              "min-h-13 text-xs",
              view.note.tone === "danger" ? "text-destructive-foreground" : "text-muted-foreground",
            )}
          >
            {view.note.text}
          </p>
        )}
        <div className="flex min-h-7 items-center justify-between gap-2 border-t pt-3">
          <span className="min-w-0">
            {restart ? (
              <RestartBadge unit={unit} />
            ) : running && live.rate !== null ? (
              <Throughput rate={live.rate} className="text-2xs text-muted-foreground" />
            ) : null}
          </span>
          {view.action === null ? null : <PowerAction unit={unit} action={view.action} />}
        </div>
      </div>
    </Card>
  );
}
