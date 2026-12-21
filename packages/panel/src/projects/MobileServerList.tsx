import { ArrowDownUp, ChevronDown, RotateCcw, SquareTerminal } from "lucide-react";
import { useRef } from "react";

import type { Schemas } from "../api/client.ts";
import { useSampleHistory } from "../api/events.ts";
import { useConsoleShortcuts, type ConsoleShortcut } from "../console/useConsoleShortcuts.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { followGrowth } from "../ui/followGrowth.ts";
import { formatDuration, useNow } from "../ui/Time.tsx";
import { cardOf } from "../units/card.ts";
import { MobileReadings } from "../units/MobileReadings.tsx";
import { RestartBadge } from "../units/RestartNeeded.tsx";
import { RunsWhat } from "../units/RunsWhat.tsx";
import { NetworkRate, ServerAddress, ServerNote } from "../units/ServerCard.tsx";
import { formatRate, formatUptime, liveOf, totalRate, type Live } from "../units/telemetry.ts";
import { isActive, isRunning, KindTile, needsAttention, StatePill } from "../units/UnitState.tsx";

type Unit = Schemas["Unit"];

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

function ConsoleLink({ shortcut }: { readonly shortcut: ConsoleShortcut | undefined }) {
  if (shortcut === undefined) {
    return <span aria-hidden className="w-12.5 shrink-0" />;
  }
  return (
    <Link to={shortcut.to} aria-label={shortcut.label} className={cn(ACTION, "w-12.5")}>
      <SquareTerminal aria-hidden className="size-4.5" />
    </Link>
  );
}

function MobileServerRow({
  org,
  unit,
  shortcut,
  consoles,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly shortcut: ConsoleShortcut | undefined;
  /** Whether any row may link to a console, so the readings of all rows stay in line. */
  readonly consoles: boolean;
}) {
  const { tone, highlight, note } = cardOf(unit);
  const off = tone === "idle";
  const live = liveOf(unit, useSampleHistory(unit.id));
  const active = isActive(unit.observedState);
  const row = useRef<HTMLLIElement>(null);

  return (
    <Disclosure.Root
      render={<li ref={row} />}
      className={cn("min-w-0", highlight)}
      onOpenChange={(open) => {
        if (open && row.current !== null) followGrowth(row.current);
      }}
    >
      <div
        className={cn(
          "relative flex min-h-12.25 min-w-0 items-center pl-4 transition-colors has-[[data-server-link]:active]:bg-accent/50 max-[23rem]:min-h-11",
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
              consoles ? "after:right-23.5" : "after:right-11",
              off && "text-muted-foreground",
            )}
          >
            {unit.name}
          </Link>
          <div className="flex min-w-0 items-center gap-1">
            <StatePill unit={unit} size="row" />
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
        <MobileReadings cpu={live.cpu} memory={live.memory} active={active} />
        <Disclosure.Trigger
          aria-label={`Details for ${unit.name}`}
          className={cn(ACTION, "group w-11")}
        >
          <ChevronDown
            aria-hidden
            className="size-4 transition-transform duration-200 group-data-[panel-open]:rotate-180 motion-reduce:transition-none"
          />
        </Disclosure.Trigger>
        {consoles ? <ConsoleLink shortcut={shortcut} /> : null}
      </div>
      <Disclosure.Panel>
        <ServerDetails org={org} unit={unit} live={live} />
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

export function MobileServerList({
  org,
  units,
}: {
  readonly org: string;
  readonly units: ReadonlyArray<Unit>;
}) {
  const shortcuts = useConsoleShortcuts(org, units);
  return (
    <Card>
      <ul className="divide-y divide-border/64">
        {units.map((unit, index) => (
          <MobileServerRow
            key={unit.id}
            org={org}
            unit={unit}
            shortcut={shortcuts.at(index)}
            consoles={shortcuts.visible}
          />
        ))}
      </ul>
    </Card>
  );
}
