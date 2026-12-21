import { TriangleAlert } from "lucide-react";
import { useState, type ComponentProps } from "react";

import type { Schemas } from "../api/client.ts";
import { getSampleHistories, useUnitsSampleHistories } from "../api/events.ts";
import { ATTENTION, type StateFilter } from "../home/fleetFilter.ts";
import { StateMenu } from "../home/StateMenu.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { useShell } from "../navigation/shell.ts";
import { countOf } from "../ui/count.ts";
import { GroupHead } from "../ui/Group.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { useDisplayed } from "../ui/useDisplayed.ts";
import { ViewPicker, useViewPreference } from "../ui/ViewPicker.tsx";
import { useShownAddresses } from "../units/Addresses.tsx";
import { ServerCard } from "../units/ServerCard.tsx";
import { ServerTable } from "../units/ServerTable.tsx";
import { pulseOf, sortedBy, type SortKey } from "../units/telemetry.ts";
import { unitView } from "../units/UnitState.tsx";
import { MobileServerList } from "./MobileServerList.tsx";
import { PulseStrip } from "./ProjectPulse.tsx";

const serverCount = (count: number) => `${count} ${count === 1 ? "server" : "servers"}`;

interface Order {
  readonly key: SortKey;
  readonly rank: ReadonlyMap<string, number>;
}

/** Addresses settle as rows load and access changes, and rarely move after: rank them live. */
const liveOrder = (
  order: Order | null,
  units: ReadonlyArray<Schemas["Unit"]>,
  addresses: ReadonlyMap<string, string>,
): Order | null =>
  order?.key !== "address"
    ? order
    : {
        key: order.key,
        rank: new Map(
          sortedBy(units, new Map(), "address", (unit) => addresses.get(unit.id)).map(
            (unit, index) => [unit.id, index],
          ),
        ),
      };

const visibleUnits = (
  units: ReadonlyArray<Schemas["Unit"]>,
  needle: string,
  state: StateFilter | null,
  order: Order | null,
) => {
  const matches = units.filter((unit) => {
    if (state !== null && !state.matches(unit)) return false;
    return (
      needle === "" ||
      unit.name.toLowerCase().includes(needle) ||
      unitView(unit).label.toLowerCase().includes(needle)
    );
  });
  if (order === null) return matches;
  const rank = (unit: Schemas["Unit"]) => order.rank.get(unit.id) ?? order.rank.size;
  return matches.toSorted((a, b) => rank(a) - rank(b));
};

// Choose the default from the full project size, before filtering.
const serverViews = (count: number) =>
  count > 12 ? (["table", "cards"] as const) : (["cards", "table"] as const);

export function Fleet({
  org,
  project,
  units,
}: {
  readonly org: string;
  readonly project: string;
  readonly units: ReadonlyArray<Schemas["Unit"]>;
}) {
  const mobile = useShell() === "phone";
  const [fallback, alternate] = serverViews(units.length);
  const [layout, select] = useViewPreference(`alloco_server_view_${project}`, fallback, alternate);
  const viewPicker = useDisplayed();
  const addresses = useShownAddresses(units);
  // Keep the chosen order stable while readings update.
  const [order, setOrder] = useState<Order | null>(null);
  const sort = order?.key ?? null;
  const rankBy = (next: SortKey | null) => {
    setOrder(
      next === null
        ? null
        : {
            key: next,
            rank: new Map(
              sortedBy(units, getSampleHistories(), next).map((unit, index) => [unit.id, index]),
            ),
          },
    );
  };
  const [query, setQuery] = useState("");
  const [state, setState] = useState<StateFilter | null>(null);

  const filter = (value: string, next = state) => {
    setQuery(value);
    setState(next);
    rankBy(sort);
  };
  const needle = query.trim().toLowerCase();
  const attention = units.filter(ATTENTION.matches).length;
  const shown = visibleUnits(units, needle, state, liveOrder(order, units, addresses));
  const openFirst = () => {
    const [unit] = shown;
    if (needle !== "" && unit !== undefined) navigate(paths.server(org, unit.id));
  };

  return (
    <section className="@container flex min-w-0 flex-col gap-6 desk:gap-7" aria-label="Servers">
      <ProjectPulseStrip units={units} sort={sort} onSort={rankBy} />
      <div className="@container/group flex min-w-0 flex-col gap-3">
        <GroupHead
          icon="server"
          title="Servers"
          count={countOf(shown.length, units.length)}
          toolbar={
            <>
              <QuickFilter
                label="Filter by name or status"
                placeholder="Name or status"
                value={query}
                onChange={filter}
                onOpenFirst={openFirst}
              />
              <StateMenu state={state} onStateChange={(next) => filter(query, next)} />
              {!mobile && (
                <ViewPicker
                  ref={viewPicker.ref}
                  label="Server view"
                  alternative="table"
                  value={layout}
                  onChange={select}
                  className="hidden desk:@xl:flex"
                />
              )}
            </>
          }
          actions={
            state === ATTENTION || attention > 0 ? (
              <AttentionFilter
                count={attention}
                active={state === ATTENTION}
                onChange={(next) => filter(query, next)}
              />
            ) : null
          }
        />
        <span className="sr-only" role="status">
          {shown.length > 0 ? serverCount(shown.length) : ""}
        </span>
        {shown.length === 0 ? (
          <p
            role="status"
            className="px-4 py-6 text-center text-sm wrap-anywhere text-muted-foreground"
          >
            {state && !units.some(state.matches)
              ? state.none
              : `No servers match “${query.trim()}”.`}
          </p>
        ) : (
          <Servers
            org={org}
            units={shown}
            view={mobile ? "phone" : viewPicker.displayed ? layout : "cards"}
            sort={sort}
            onSort={rankBy}
          />
        )}
      </div>
    </section>
  );
}

function ProjectPulseStrip({
  units,
  sort,
  onSort,
}: {
  readonly units: ReadonlyArray<Schemas["Unit"]>;
  readonly sort: SortKey | null;
  readonly onSort: (next: SortKey | null) => void;
}) {
  const histories = useUnitsSampleHistories(units.map((unit) => unit.id));
  return <PulseStrip pulse={pulseOf(units, histories)} sort={sort} onSort={onSort} />;
}

function Servers({
  org,
  units,
  view,
  sort,
  onSort,
}: ComponentProps<typeof ServerTable> & { readonly view: "phone" | "table" | "cards" }) {
  if (view === "phone") return <MobileServerList org={org} units={units} />;
  if (view === "table") return <ServerTable org={org} units={units} sort={sort} onSort={onSort} />;
  return (
    <div className="grid gap-3 @min-[37rem]:grid-cols-2 @min-[58rem]:grid-cols-3 @min-[82rem]:grid-cols-4">
      {units.map((unit) => (
        <ServerCard key={unit.id} org={org} unit={unit} />
      ))}
    </div>
  );
}

function AttentionFilter({
  count,
  active,
  onChange,
}: {
  readonly count: number;
  readonly active: boolean;
  readonly onChange: (next: StateFilter | null) => void;
}) {
  return (
    <Button
      variant="ghost"
      aria-pressed={active}
      className="touch-target gap-1 px-2 text-warning-foreground aria-pressed:bg-warning/15"
      aria-label={`Needs attention, ${serverCount(count)}`}
      onClick={() => onChange(active ? null : ATTENTION)}
    >
      <TriangleAlert /> {count}
    </Button>
  );
}
