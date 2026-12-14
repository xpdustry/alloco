import { Collapsible } from "@base-ui/react/collapsible";
import { ArrowDownUp, ChevronDown, RotateCcw, SquareTerminal } from "lucide-react";
import { useRef } from "react";

import { useCapabilities, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useSampleHistory } from "../api/events.ts";
import { interactive } from "../console/interactive.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { followGrowth } from "../ui/followGrowth.ts";
import { formatDuration, useNow } from "../ui/Time.tsx";
import { usageValueTone } from "../ui/Usage.tsx";
import { cardOf } from "../units/card.ts";
import { RestartBadge } from "../units/RestartNeeded.tsx";
import { RunsWhat } from "../units/RunsWhat.tsx";
import { NetworkRate, ServerAddress, ServerNote } from "../units/ServerCard.tsx";
import { formatRate, formatUptime, liveOf, totalRate, type Live } from "../units/telemetry.ts";
import { isActive, isRunning, KindTile, needsAttention, StatePill } from "../units/UnitState.tsx";

import "../home/mobileFleet.css";

type Unit = Schemas["Unit"];

function Reading({
  label,
  part,
  active,
}: {
  readonly label: string;
  readonly part: number | undefined;
  readonly active: boolean;
}) {
  const tone = part === undefined ? undefined : usageValueTone(part);
  return (
    <div>
      <small>{label}</small>{" "}
      {!active ? (
        <span className="text-muted-foreground">Off</span>
      ) : part === undefined ? (
        <span className="text-muted-foreground">
          <span aria-hidden>–</span>
          <span className="sr-only">No reading yet</span>
        </span>
      ) : (
        <span className={cn(tone, tone && "font-bold")}>{Math.round(part * 100)}%</span>
      )}
    </div>
  );
}

function Uptime({ startedAt }: { readonly startedAt: string }) {
  const now = useNow();
  return (
    <time dateTime={startedAt} className="shrink-0 whitespace-nowrap tabular-nums">
      <span aria-hidden>Up {formatUptime(startedAt, now)}</span>
      <span className="sr-only">Up for {formatDuration(startedAt, now)}</span>
    </time>
  );
}

/** Mounted only while open, so a closed row never reads its addresses. */
function ServerDetails({
  org,
  unit,
  live,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly live: Live;
}) {
  const failure = needsAttention(unit) ? (unit.setup?.error ?? unit.runtime.cause)?.trim() : "";
  return (
    <div className="grid gap-1.5 pr-4 pb-3 pl-14 text-xs text-muted-foreground max-[23rem]:pr-3 max-[23rem]:pl-12">
      {failure ? <ServerNote note={failure} /> : null}
      <div className="flex min-h-7 min-w-0 items-center justify-between gap-3">
        <ServerAddress org={org} unit={unit} />
        {live.sample !== undefined || isRunning(unit) ? (
          <NetworkRate name={unit.name} rate={live.rate}>
            <span className="inline-flex shrink-0 items-center gap-1 font-mono whitespace-nowrap text-foreground">
              <ArrowDownUp className="size-3.5 text-muted-foreground" aria-hidden />
              {live.rate ? formatRate(totalRate(live.rate)) : "–"}
            </span>
          </NetworkRate>
        ) : null}
      </div>
      <div className="flex min-w-0 items-center gap-x-2">
        <RunsWhat unit={unit} />
        {isRunning(unit) && unit.runtime.startedAt !== null ? (
          <Uptime startedAt={unit.runtime.startedAt} />
        ) : null}
      </div>
      <RestartBadge unit={unit} className="justify-self-start" />
    </div>
  );
}

const ACTION =
  "relative z-2 flex shrink-0 items-center justify-center self-stretch text-muted-foreground focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring transition-colors hover:text-foreground active:bg-accent";

/** Leaves the slot blank until the answer is in. A failed check still links: the server page retries. */
function ConsoleLink({
  org,
  unit,
  gate,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly gate: Capability | undefined;
}) {
  if (gate === undefined || gate.state === "checking" || gate.state === "denied") {
    return <span aria-hidden className="w-11 shrink-0" />;
  }
  return (
    <Link
      to={paths.server(org, unit.id, "console")}
      aria-label={`${interactive(unit) ? "Console" : "Logs"} for ${unit.name}`}
      className={cn(ACTION, "w-11")}
    >
      <SquareTerminal aria-hidden className="size-4.5" />
    </Link>
  );
}

function MobileServerRow({
  org,
  unit,
  gate,
  consoles,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly gate: Capability | undefined;
  /** Whether any row may link to a console, so the readings of all rows stay in line. */
  readonly consoles: boolean;
}) {
  const { tone, highlight, note } = cardOf(unit);
  const off = tone === "idle";
  const live = liveOf(unit, useSampleHistory(unit.id));
  const active = isActive(unit.observedState);
  const row = useRef<HTMLLIElement>(null);

  return (
    <Collapsible.Root
      render={<li ref={row} />}
      className={cn("min-w-0", highlight)}
      onOpenChange={(open) => {
        if (open && row.current !== null) followGrowth(row.current);
      }}
    >
      <div
        className={cn(
          "relative flex min-h-12.25 min-w-0 items-center pl-4 transition-colors has-[[data-server-link]:active]:bg-accent/50 max-[23rem]:min-h-11 max-[23rem]:pl-3",
          !consoles && "pr-1.5",
        )}
      >
        <KindTile
          unit={unit}
          className={cn("size-7.5 rounded-lg", off && "opacity-60 grayscale")}
        />
        <div className="grid min-w-0 flex-1 gap-0.5 py-1 pl-2.5 max-[23rem]:pl-1.5">
          <Link
            data-server-link=""
            to={paths.server(org, unit.id)}
            className={cn(
              "truncate text-sm leading-tight font-semibold outline-none after:absolute after:inset-y-0 after:left-0 after:z-1 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring",
              consoles ? "after:right-22" : "after:right-11",
              off && "text-muted-foreground",
            )}
          >
            {unit.name}
          </Link>
          <div className="flex min-w-0 items-center gap-1">
            <StatePill
              unit={unit}
              className="max-w-full gap-1 px-1.5 py-0 text-2xs whitespace-normal max-[23rem]:px-1"
            />
            {unit.config?.pendingRestart === true ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs font-medium text-warning-foreground max-[23rem]:absolute max-[23rem]:top-0.5 max-[23rem]:left-2 max-[23rem]:rounded-full max-[23rem]:bg-card max-[23rem]:p-0.5">
                <RotateCcw aria-hidden className="size-3" />
                <span aria-hidden className={cn(tone !== "ok" && "hidden", "max-[23rem]:hidden")}>
                  Restart
                </span>
                <span className="sr-only">Restart needed</span>
              </span>
            ) : null}
          </div>
          {note === null ? null : (
            <div className="truncate text-xs text-muted-foreground">{note}</div>
          )}
        </div>
        <div data-fleet-readings="" className="text-xs font-semibold tabular-nums">
          <Reading label="CPU" part={live.cpu} active={active} />
          <Reading label="RAM" part={live.memory} active={active} />
        </div>
        <Collapsible.Trigger
          aria-label={`Details for ${unit.name}`}
          className={cn(ACTION, "group w-11")}
        >
          <ChevronDown
            aria-hidden
            className="size-4 transition-transform duration-200 group-data-[panel-open]:rotate-180 motion-reduce:transition-none"
          />
        </Collapsible.Trigger>
        {consoles ? <ConsoleLink org={org} unit={unit} gate={gate} /> : null}
      </div>
      <Collapsible.Panel className="collapsible-panel">
        <ServerDetails org={org} unit={unit} live={live} />
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

export function MobileServerList({
  org,
  units,
}: {
  readonly org: string;
  readonly units: ReadonlyArray<Unit>;
}) {
  const gates = useCapabilities(
    units.map((unit) => ({ action: "console.read", targets: { unit: unit.id } })),
  );
  const consoles = gates.some((gate) => gate.state !== "denied");
  return (
    <ul className="divide-y divide-border/64 border-b border-border/64">
      {units.map((unit, index) => (
        <MobileServerRow
          key={unit.id}
          org={org}
          unit={unit}
          gate={gates[index]}
          consoles={consoles}
        />
      ))}
    </ul>
  );
}
