import { ArrowDown, ArrowDownUp } from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { useSampleHistory } from "../api/events.ts";
import { cn } from "../ui/cn.ts";
import { cardOf } from "./card.ts";
import { RestartBadge } from "./RestartNeeded.tsx";
import {
  Meter,
  NetworkRate,
  ServerAddress,
  ServerName,
  ServerNote,
  ServerStatus,
} from "./ServerCard.tsx";
import { liveOf, type SortKey } from "./telemetry.ts";

type Unit = Schemas["Unit"];

function ServerRow({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const view = cardOf(unit);
  const live = liveOf(unit, useSampleHistory(unit.id));
  const restart = unit.config?.pendingRestart === true;
  return (
    <tr
      className={cn(
        "relative border-t transition-colors hover:bg-muted/40 @max-4xl:grid-servers @max-4xl:items-start @max-4xl:gap-y-1 @max-4xl:py-2.5 @4xl:*:px-2 @4xl:*:py-1.5 @4xl:*:align-top @4xl:*:first:pl-4 @4xl:*:last:pr-4",
        view.highlight,
      )}
    >
      <td className={cn("@4xl:h-14.25", view.tone === "idle" && "text-muted-foreground")}>
        <ServerName org={org} unit={unit} />
        {restart ? <RestartBadge unit={unit} className="pointer-events-none mt-0.5" /> : null}
      </td>
      <td className="col-start-2 row-start-1">
        <ServerStatus unit={unit} className="flex-row items-center gap-1.5" />
      </td>
      <td className="col-span-2 col-start-1 row-start-2">
        <div className="mt-1 @4xl:-my-0.5">
          <ServerAddress org={org} unit={unit} />
        </div>
      </td>
      {view.note === null ? (
        <>
          <td className="col-start-3 row-span-2 row-start-1">
            <Meter metric="cpu" unit={unit} live={live} compact />
          </td>
          <td className="col-start-4 row-span-2 row-start-1">
            <Meter metric="memory" unit={unit} live={live} compact />
          </td>
          <td className="col-start-5 row-span-2 row-start-1">
            <NetworkRate name={unit.name} rate={live.rate} inTable />
          </td>
        </>
      ) : (
        <td colSpan={3} className="col-span-3 col-start-3 row-span-2 row-start-1 *:mt-0.5">
          <ServerNote note={view.note} />
        </td>
      )}
    </tr>
  );
}

const metrics = [
  { id: "cpu", label: "CPU", width: "@4xl:w-28" },
  { id: "memory", label: "Memory", width: "@4xl:w-32" },
  { id: "network", label: "Network", width: "@4xl:w-32" },
] as const;

export function ServerTable({
  org,
  units,
  sort,
  onSort,
}: {
  readonly org: string;
  readonly units: ReadonlyArray<Unit>;
  readonly sort: SortKey | null;
  readonly onSort: (next: SortKey | null) => void;
}) {
  return (
    <div className="overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
      <table
        aria-label="Servers"
        className="w-full table-fixed text-left text-xs tabular-nums @max-4xl:block"
      >
        <thead className="text-muted-foreground @max-4xl:block">
          <tr className="*:font-medium @max-4xl:grid-servers @max-4xl:items-center @4xl:*:px-2 @4xl:*:first:pl-4">
            <th scope="col">Server</th>
            <th scope="col" className="@4xl:w-36">
              Status
            </th>
            <th scope="col" className="@max-4xl:sr-only">
              Address
            </th>
            {metrics.map(({ id, label, width }) => {
              const active = sort === id;
              const Arrow = active ? ArrowDown : ArrowDownUp;
              return (
                <th
                  scope="col"
                  key={id}
                  className={width}
                  aria-sort={active ? "descending" : undefined}
                >
                  <button
                    type="button"
                    className={cn(
                      "flex h-9 cursor-pointer items-center gap-1 rounded-md focus-ring hover:text-foreground",
                      active && "text-foreground",
                    )}
                    onClick={() => onSort(active ? null : id)}
                  >
                    {label}
                    <Arrow aria-hidden className="size-3" />
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="@max-4xl:block">
          {units.map((unit) => (
            <ServerRow key={unit.id} org={org} unit={unit} />
          ))}
        </tbody>
      </table>
    </div>
  );
}
