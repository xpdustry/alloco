import "./serverTable.css";
import { ArrowDown, ArrowDownUp, SquareTerminal } from "lucide-react";

import { useCapabilities, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useSampleHistory } from "../api/events.ts";
import { interactive } from "../console/interactive.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { Tooltip } from "../ui/Tooltip.tsx";
import { cardOf } from "./card.ts";
import { RestartBadge } from "./RestartNeeded.tsx";
import { RunsWhat } from "./RunsWhat.tsx";
import { Meter, NetworkRate, ServerAddress, ServerNote, ServerStatus } from "./ServerCard.tsx";
import { liveOf, type SortKey } from "./telemetry.ts";
import { KindTile } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

/** Leaves the slot blank while checking or denied; a failed check still links so the server page retries. */
function ConsoleCell({
  org,
  unit,
  gate,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly gate: Capability | undefined;
}) {
  const permitted = gate !== undefined && gate.state !== "checking" && gate.state !== "denied";
  if (!permitted) {
    return <td data-cell="console" className="@4xl:pr-3 @4xl:pl-1.5" />;
  }
  return (
    <td data-cell="console" className="text-right @4xl:pr-3 @4xl:pl-1.5">
      <Tooltip content={interactive(unit) ? "Open console" : "Open logs"} className="relative z-10">
        <Link
          to={paths.server(org, unit.id, "console")}
          aria-label={`${interactive(unit) ? "Console" : "Logs"} for ${unit.name}`}
          className="relative z-10 inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground/80 focus-ring transition-colors group-hover/row:text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
        >
          <SquareTerminal aria-hidden className="size-4" />
        </Link>
      </Tooltip>
    </td>
  );
}

function ServerRow({
  org,
  unit,
  consoleGate,
  showConsole,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly consoleGate: Capability | undefined;
  readonly showConsole: boolean;
}) {
  const view = cardOf(unit);
  const off = view.tone === "idle";
  const live = liveOf(unit, useSampleHistory(unit.id));
  const restart = unit.config?.pendingRestart === true;
  return (
    <tr
      data-server-row=""
      className={cn(
        "group/row relative border-t border-border/60 transition-colors first:border-t-0 @4xl:h-11.5 @4xl:*:px-2.5 @4xl:*:py-1.5 @4xl:*:align-middle @4xl:*:first:pl-4 @4xl:*:last:pr-4",
        view.highlight ?? "hover:bg-muted/35",
      )}
    >
      <td className={cn("min-w-0", off && "text-muted-foreground")}>
        <div className="flex min-w-0 items-center gap-2.5">
          <KindTile
            unit={unit}
            size="sm"
            className={cn("size-7 rounded-md [&_svg]:size-3.5", off && "opacity-55 grayscale")}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <Link
                data-server-row-link=""
                to={paths.server(org, unit.id)}
                className="min-w-0 truncate text-sm leading-4.5 font-semibold tracking-tight outline-none after:absolute after:inset-0 after:z-1 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
              >
                {unit.name}
              </Link>
              {restart ? (
                <RestartBadge
                  unit={unit}
                  className="pointer-events-none h-4.5 shrink-0 px-1.5 text-2xs"
                />
              ) : null}
            </div>
            <div className="mt-0.5 flex min-w-0 gap-x-1.5 text-2xs leading-3.5 text-muted-foreground empty:hidden">
              <RunsWhat unit={unit} className="pointer-events-none" />
            </div>
          </div>
        </div>
      </td>
      <td data-cell="status">
        <ServerStatus unit={unit} className="flex-row items-center gap-1.5" />
      </td>
      <td data-cell="address">
        <ServerAddress org={org} unit={unit} />
      </td>
      {view.note === null ? (
        <>
          <td data-cell="cpu">
            <Meter metric="cpu" unit={unit} live={live} compact />
          </td>
          <td data-cell="memory">
            <Meter metric="memory" unit={unit} live={live} compact />
          </td>
          <td data-cell="network">
            <NetworkRate name={unit.name} rate={live.rate} inTable />
          </td>
        </>
      ) : (
        <td colSpan={3} data-cell="note">
          <ServerNote note={view.note} />
        </td>
      )}
      {showConsole ? <ConsoleCell org={org} unit={unit} gate={consoleGate} /> : null}
    </tr>
  );
}

const METRICS = [
  { id: "cpu", label: "CPU", width: "@4xl:w-28 @5xl:w-32" },
  { id: "memory", label: "Memory", width: "@4xl:w-36 @5xl:w-40" },
  { id: "network", label: "Network", width: "@4xl:w-26 @5xl:w-28" },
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
  const consoleGates = useCapabilities(
    units.map((unit) => ({ action: "console.read", targets: { unit: unit.id } })),
  );
  const showConsole = consoleGates.some((gate) => gate.state !== "denied");
  return (
    <div className="overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
      <table
        aria-label="Servers"
        data-server-table=""
        data-has-console={showConsole ? "" : undefined}
        className="w-full table-fixed text-left text-xs tabular-nums"
      >
        <thead className="border-b border-border/70 bg-muted/20 text-muted-foreground">
          <tr className="*:font-medium @4xl:*:px-2.5 @4xl:*:first:pl-4 @4xl:*:last:pr-4">
            <th scope="col" className="@4xl:h-9">
              Server
            </th>
            <th scope="col" className="@4xl:h-9 @4xl:w-40 @6xl:w-42">
              Status
            </th>
            <th scope="col" className="h-9 @max-4xl:sr-only @4xl:w-44 @5xl:w-56 @6xl:w-64">
              Address
            </th>
            {METRICS.map(({ id, label, width }) => {
              const active = sort === id;
              const Arrow = active ? ArrowDown : ArrowDownUp;
              return (
                <th
                  scope="col"
                  key={id}
                  className={cn("h-9", width)}
                  aria-sort={active ? "descending" : undefined}
                >
                  <button
                    type="button"
                    className={cn(
                      "group inline-flex h-9 cursor-pointer items-center gap-1 rounded-md focus-ring transition-colors hover:text-foreground",
                      active && "text-foreground",
                    )}
                    onClick={() => onSort(active ? null : id)}
                  >
                    {label}
                    <Arrow
                      aria-hidden
                      className={cn(
                        "size-3 shrink-0",
                        active ? "text-brand" : "opacity-60 group-hover:opacity-100",
                      )}
                    />
                  </button>
                </th>
              );
            })}
            {showConsole ? (
              <th scope="col" className="h-9 @4xl:w-12 @4xl:pr-3 @4xl:pl-1.5">
                <span className="sr-only">Console</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {units.map((unit, index) => (
            <ServerRow
              key={unit.id}
              org={org}
              unit={unit}
              consoleGate={consoleGates[index]}
              showConsole={showConsole}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
