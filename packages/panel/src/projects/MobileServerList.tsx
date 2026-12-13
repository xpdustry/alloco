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
import { formatUptime, liveOf } from "../units/telemetry.ts";
import { isRunning, KindTile, unitView } from "../units/UnitState.tsx";

type Unit = Schemas["Unit"];

const percent = (part: number) => `${Math.round(part * 100)}%`;

function MobileServerRow({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const view = cardOf(unit);
  const state = unitView(unit);
  const off = view.tone === "idle";
  const live = liveOf(unit, useSampleHistory(unit.id));
  const now = useNow();
  const restart = unit.config?.pendingRestart === true;
  const cause = view.note;

  return (
    <li className={cn("relative px-4 py-3 transition-colors active:bg-accent/50", view.highlight)}>
      <div className={cn("flex min-w-0 items-center gap-3", off && "text-muted-foreground")}>
        <KindTile unit={unit} className={cn("size-8 rounded-lg", off && "opacity-60 grayscale")} />
        <div className="min-w-0 flex-1">
          <Link
            to={paths.server(org, unit.id)}
            className="block truncate text-sm leading-5 font-semibold outline-none after:absolute after:inset-0 after:z-1 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          >
            {unit.name}
          </Link>
          <div className="mt-0.5 flex min-w-0 items-center gap-x-2 text-xs text-muted-foreground">
            {cause !== null ? (
              <span className="truncate">{cause}</span>
            ) : (
              <RunsWhat unit={unit} className="pointer-events-none" />
            )}
          </div>
        </div>
        <div className="pointer-events-none flex shrink-0 items-center gap-2">
          <div className="flex flex-col items-end">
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
                className="text-2xs whitespace-nowrap text-muted-foreground tabular-nums"
              >
                <span aria-hidden>{formatUptime(unit.runtime.startedAt, now)}</span>
                <span className="sr-only">for {formatDuration(unit.runtime.startedAt, now)}</span>
              </time>
            ) : null}
          </div>
          <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
        </div>
      </div>
      <div className="mt-2 flex min-h-6 min-w-0 items-center justify-between gap-1 @sm:pl-11">
        <ServerAddress org={org} unit={unit} />
        {restart ? (
          <RestartBadge unit={unit} className="pointer-events-none shrink-0" />
        ) : live.cpu !== undefined && live.memory !== undefined ? (
          <NetworkRate name={unit.name} rate={live.rate}>
            <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-2xs text-muted-foreground tabular-nums">
              <span className={usageValueTone(live.cpu)}>CPU {percent(live.cpu)}</span>
              <span className={usageValueTone(live.memory)}>Mem {percent(live.memory)}</span>
              {live.rate ? <ArrowDownUp className="size-3" aria-hidden /> : null}
            </span>
          </NetworkRate>
        ) : null}
      </div>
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
