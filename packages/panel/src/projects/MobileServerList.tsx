import { ArrowDownUp, ChevronRight } from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { useSampleHistory } from "../api/events.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { STATUS_TEXT, StatusDot } from "../ui/StatusDot.tsx";
import { formatDuration, useNow } from "../ui/Time.tsx";
import { usageValueTone } from "../ui/Usage.tsx";
import { cardOf } from "../units/card.ts";
import { RestartBadge } from "../units/RestartNeeded.tsx";
import { RunsWhat } from "../units/RunsWhat.tsx";
import { NetworkRate, ServerAddress } from "../units/ServerCard.tsx";
import { formatRate, formatUptime, liveOf, totalRate, type Live } from "../units/telemetry.ts";
import { isRunning, KindTile, unitView } from "../units/UnitState.tsx";

type Unit = Schemas["Unit"];

const percent = (part: number) => `${Math.round(part * 100)}%`;

function MobileMetrics({ name, live }: { readonly name: string; readonly live: Live }) {
  return (
    <div className="-mx-4 mt-1 grid min-h-5 grid-cols-3 items-center text-xs tabular-nums">
      <span className="flex items-center gap-1.5 pl-4">
        <span className="text-muted-foreground">CPU</span>
        <span className={cn("font-mono", live.cpu !== undefined && usageValueTone(live.cpu))}>
          {live.cpu === undefined ? "–" : percent(live.cpu)}
        </span>
      </span>
      <span className="flex items-center gap-1.5 pl-2">
        <span className="text-muted-foreground">Memory</span>
        <span className={cn("font-mono", live.memory !== undefined && usageValueTone(live.memory))}>
          {live.memory === undefined ? "–" : percent(live.memory)}
        </span>
      </span>
      <div className="flex justify-end pr-4">
        <NetworkRate name={name} rate={live.rate}>
          <span className="inline-flex items-center gap-1 font-mono text-foreground @max-sm:text-2xs">
            <ArrowDownUp className="size-3.5 text-muted-foreground" aria-hidden />
            {live.rate ? formatRate(totalRate(live.rate)) : "–"}
          </span>
        </NetworkRate>
      </div>
    </div>
  );
}

function MobileServerRow({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const view = cardOf(unit);
  const state = unitView(unit);
  const off = view.tone === "idle";
  const live = liveOf(unit, useSampleHistory(unit.id));
  const now = useNow();
  const restart = unit.config?.pendingRestart === true;
  const cause = view.note;

  return (
    <li
      className={cn("relative px-4 py-2.5 transition-colors active:bg-accent/50", view.highlight)}
    >
      <div className={cn("flex min-w-0 items-center gap-3", off && "text-muted-foreground")}>
        <KindTile unit={unit} className={cn("size-9 rounded-lg", off && "opacity-60 grayscale")} />
        <div className="min-w-0 flex-1">
          <Link
            to={paths.server(org, unit.id)}
            className="block truncate text-sm leading-5 font-semibold outline-none after:absolute after:inset-0 after:z-1 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          >
            {unit.name}
          </Link>
          <div className="flex min-w-0 items-center gap-x-2 text-xs text-muted-foreground">
            {cause !== null ? (
              <span className="truncate">{cause}</span>
            ) : (
              <RunsWhat unit={unit} className="pointer-events-none" />
            )}
          </div>
        </div>
        <div className="pointer-events-none flex shrink-0 items-center gap-2">
          <div className="flex flex-col items-end gap-0.5">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap",
                STATUS_TEXT[state.tone],
              )}
            >
              <StatusDot tone={state.tone} className="size-1.5" />
              {state.label}
            </span>
            {isRunning(unit) && unit.runtime.startedAt !== null ? (
              <time
                dateTime={unit.runtime.startedAt}
                className="font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums"
              >
                <span aria-hidden>{formatUptime(unit.runtime.startedAt, now)}</span>
                <span className="sr-only">for {formatDuration(unit.runtime.startedAt, now)}</span>
              </time>
            ) : null}
          </div>
          <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
        </div>
      </div>
      <div className="mt-1 flex min-h-6 min-w-0 items-center justify-between gap-1 @sm:pl-12">
        <ServerAddress org={org} unit={unit} />
        {restart ? <RestartBadge unit={unit} className="pointer-events-none shrink-0" /> : null}
      </div>
      {live.sample !== undefined || isRunning(unit) ? (
        <MobileMetrics name={unit.name} live={live} />
      ) : null}
    </li>
  );
}

export function MobileServerList({
  org,
  units,
}: {
  readonly org: string;
  readonly units: ReadonlyArray<Unit>;
}) {
  return (
    <ul className="divide-y border-b">
      {units.map((unit) => (
        <MobileServerRow key={unit.id} org={org} unit={unit} />
      ))}
    </ul>
  );
}
