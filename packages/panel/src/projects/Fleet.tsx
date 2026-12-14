import { LayoutGrid, List, TriangleAlert } from "lucide-react";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import { useSampleHistories } from "../api/events.ts";
import { ATTENTION, type StateFilter } from "../home/fleetFilter.ts";
import { StateMenu } from "../home/StateMenu.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { useDisplayed } from "../ui/useDisplayed.ts";
import { ServerCard } from "../units/ServerCard.tsx";
import { ServerTable } from "../units/ServerTable.tsx";
import { pulseOf, sortedBy, type SortKey } from "../units/telemetry.ts";
import { unitView } from "../units/UnitState.tsx";
import { MobileServerList } from "./MobileServerList.tsx";
import { PulseStrip } from "./ProjectPulse.tsx";

const layouts = [
  { id: "cards", title: "Card view", Icon: LayoutGrid },
  { id: "table", title: "Table view", Icon: List },
] as const;
type Layout = (typeof layouts)[number]["id"];

const serverCount = (count: number) => `${count} ${count === 1 ? "server" : "servers"}`;

const storedLayout = (key: string): Layout => {
  try {
    return globalThis.localStorage.getItem(key) === "cards" ? "cards" : "table";
  } catch {
    return "table";
  }
};

interface Order {
  readonly key: SortKey;
  readonly rank: ReadonlyMap<string, number>;
}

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

export function Fleet({
  org,
  project,
  units,
}: {
  readonly org: string;
  readonly project: string;
  readonly units: ReadonlyArray<Schemas["Unit"]>;
}) {
  const mobile = useIsMobile();
  const key = `alloco:server-view:${project}`;
  const [layout, setLayout] = useState(() => storedLayout(key));
  const viewPicker = useDisplayed();
  const select = (next: Layout) => {
    setLayout(next);
    try {
      globalThis.localStorage.setItem(key, next);
    } catch {}
  };
  const histories = useSampleHistories();
  // Keep the chosen order stable while readings update.
  const [order, setOrder] = useState<Order | null>(null);
  const sort = order?.key ?? null;
  const rankBy = (next: SortKey | null) => {
    setOrder(
      next === null
        ? null
        : {
            key: next,
            rank: new Map(sortedBy(units, histories, next).map((unit, index) => [unit.id, index])),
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
  const shown = visibleUnits(units, needle, state, order);
  const openFirst = () => {
    const [unit] = shown;
    if (needle !== "" && unit !== undefined) navigate(paths.server(org, unit.id));
  };

  return (
    <section className="@container flex min-w-0 flex-col md:gap-2" aria-label="Servers">
      <PulseStrip pulse={pulseOf(units, histories)} sort={sort} onSort={rankBy} />
      <div className="flex items-center gap-2 max-md:border-b max-md:px-4 max-md:py-1.5 max-[23rem]:px-3">
        <ServerCount count={shown.length} hasTools={state !== null || attention > 0} />
        <AttentionFilter
          count={attention}
          active={state === ATTENTION}
          onChange={(next) => filter(query, next)}
        />
        <QuickFilter
          label="Filter by name or status"
          placeholder={mobile ? "Filter" : "Filter by name or status"}
          className="min-w-0 flex-1 max-md:h-10 md:@3xl:max-w-60 max-md:[&_button]:size-10"
          value={query}
          onChange={filter}
          onOpenFirst={openFirst}
        />
        <StateMenu state={state} onStateChange={(next) => filter(query, next)} />
        {!mobile && (
          <div
            ref={viewPicker.ref}
            role="group"
            aria-label="Server view"
            className="hidden items-center gap-0.5 rounded-lg border bg-card p-0.5 md:@xl:flex"
          >
            {layouts.map(({ id, title, Icon }) => (
              <Tooltip key={id} content={title}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={title}
                  aria-pressed={layout === id}
                  className="rounded-md text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
                  onClick={() => select(id)}
                >
                  <Icon />
                </Button>
              </Tooltip>
            ))}
          </div>
        )}
      </div>
      {shown.length === 0 ? (
        <p
          role="status"
          className="px-4 py-6 text-center text-sm wrap-anywhere text-muted-foreground"
        >
          {state && !units.some(state.matches) ? state.none : `No servers match “${query.trim()}”.`}
        </p>
      ) : mobile ? (
        <MobileServerList org={org} units={shown} />
      ) : layout === "table" && viewPicker.displayed ? (
        <ServerTable org={org} units={shown} sort={sort} onSort={rankBy} />
      ) : (
        <div className="grid gap-3 @min-[37rem]:grid-cols-2 @min-[58rem]:grid-cols-3 @min-[82rem]:grid-cols-4">
          {shown.map((unit) => (
            <ServerCard key={unit.id} org={org} unit={unit} />
          ))}
        </div>
      )}
    </section>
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
  if (!active && count === 0) return null;
  return (
    <Button
      variant="ghost"
      aria-pressed={active}
      className="gap-1 px-2 text-warning-foreground aria-pressed:bg-warning/15 max-md:h-10"
      aria-label={`Needs attention, ${serverCount(count)}`}
      onClick={() => onChange(active ? null : ATTENTION)}
    >
      <TriangleAlert /> {count}
    </Button>
  );
}

function ServerCount({ count, hasTools }: { readonly count: number; readonly hasTools: boolean }) {
  return (
    <>
      <h2
        className={cn(
          "mr-auto flex items-center gap-2 text-base font-heading tracking-heading max-[23rem]:sr-only md:text-lg md:@max-3xl:sr-only",
          hasTools && "max-[28rem]:sr-only",
        )}
      >
        Servers
        <span className="text-sm font-normal text-muted-foreground tabular-nums">{count}</span>
      </h2>
      <span className="sr-only" role="status">
        {count > 0 ? serverCount(count) : ""}
      </span>
    </>
  );
}
