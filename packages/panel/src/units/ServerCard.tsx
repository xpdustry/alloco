import { Bytes } from "@alloco/contract/pure";
import { LoaderCircle, Play, RotateCcw, Square, X, type LucideIcon } from "lucide-react";

import { useCapability } from "../api/capabilities.ts";
import type { PowerVerb } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useLatestSample } from "../api/events.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { Button } from "../ui/shadcn/button.tsx";
import { Card } from "../ui/shadcn/card.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { Bar, cores, cpuFigure, Total } from "../ui/Usage.tsx";
import { AddressLine, useAddresses } from "./Addresses.tsx";
import { cardOf, type CardAction, type CardView } from "./card.ts";
import { useUnitPower } from "./PowerControls.tsx";
import { RestartBadge } from "./RestartNeeded.tsx";
import { RunsWhat } from "./RunsWhat.tsx";
import { isActive, KindTile, StateBadge } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

/** Ignores metric samples from previous runs. */
const useCurrentSample = (unit: Unit) => {
  const sample = useLatestSample(unit.id);
  return sample !== undefined && isActive(unit.observedState) && sample.runId === unit.runtime.runId
    ? sample
    : undefined;
};

function Meters({ unit }: { readonly unit: Unit }) {
  const sample = useCurrentSample(unit);
  const cpus = unit.limits.cpuMillis / 1000;
  const memory = unit.limits.memoryMiB * Bytes.MiB;
  const rows = [
    {
      label: "CPU",
      part: (sample?.cpuCores ?? 0) / cpus,
      max: cores(cpus),
      hint: sample === undefined ? null : `${cores(sample.cpuCores)} of ${cores(cpus)}`,
    },
    {
      label: "MEM",
      part: (sample?.memoryBytes ?? 0) / memory,
      max: Bytes.format(memory),
      hint:
        sample === undefined
          ? null
          : `${Bytes.format(sample.memoryBytes)} of ${Bytes.format(memory)}`,
    },
  ];
  return (
    <div className="flex flex-col gap-1.5 font-mono text-2xs tabular-nums">
      {rows.map((row) => (
        <Tooltip key={row.label} disabled={row.hint === null}>
          <TooltipTrigger
            render={<div className="relative z-10 grid grid-cols-meter items-center gap-x-2.5" />}
          >
            <span className="text-muted-foreground">{row.label}</span>
            <Bar part={row.part} />
            <span className="text-right whitespace-nowrap text-muted-foreground">{row.max}</span>
          </TooltipTrigger>
          <TooltipContent>{row.hint}</TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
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
              "block min-w-0 text-sm font-medium break-words outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring md:truncate",
              off && "text-muted-foreground",
            )}
          >
            {unit.name}
          </Link>
          <div className="flex min-w-0 gap-x-2 text-xs text-muted-foreground">
            <RunsWhat unit={unit} />
          </div>
        </div>
        <StateBadge unit={unit} className="shrink-0" />
      </div>
      <Addresses unit={unit} />
      <div className="mt-auto flex flex-col gap-3">
        {view.note === null ? (
          <Meters unit={unit} />
        ) : (
          <p
            className={cn(
              "min-h-10 text-xs",
              view.note.tone === "danger" ? "text-destructive-foreground" : "text-muted-foreground",
            )}
          >
            {view.note.text}
          </p>
        )}
        <div className="flex min-h-7 items-center justify-between gap-2 border-t pt-3">
          <span className="min-w-0">
            <RestartBadge unit={unit} />
          </span>
          {view.action === null ? null : <PowerAction unit={unit} action={view.action} />}
        </div>
      </div>
    </Card>
  );
}

export function Totals({
  units,
  samples,
  className,
}: {
  readonly units: ReadonlyArray<Unit>;
  readonly samples: ReadonlyMap<string, Schemas["MetricSample"]>;
  readonly className?: string;
}) {
  const on = units.filter((unit) => isActive(unit.observedState));
  const used = (pick: (sample: Schemas["MetricSample"]) => number) =>
    on.reduce((total, unit) => {
      const sample = samples.get(unit.id);
      return total + (sample?.runId === unit.runtime.runId ? pick(sample) : 0);
    }, 0);
  const cpu = {
    used: used((sample) => sample.cpuCores),
    held: on.reduce((total, unit) => total + unit.limits.cpuMillis / 1000, 0),
  };
  const mem = {
    used: used((sample) => sample.memoryBytes),
    held: on.reduce((total, unit) => total + unit.limits.memoryMiB * Bytes.MiB, 0),
  };
  return (
    <div className={cn("grid grid-cols-2 items-end gap-4", className)}>
      <Total label="CPU" used={cpu.used} held={cpu.held} format={cpuFigure} />
      <Total label="MEM" used={mem.used} held={mem.held} format={Bytes.format} />
    </div>
  );
}
