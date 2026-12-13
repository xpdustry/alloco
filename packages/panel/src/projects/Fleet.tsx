import { LayoutGrid, List, TriangleAlert } from "lucide-react";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import { useSampleHistories } from "../api/events.ts";
import { navigate, paths } from "../navigation/router.ts";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { useDisplayed } from "../ui/useDisplayed.ts";
import { ServerCard } from "../units/ServerCard.tsx";
import { ServerTable } from "../units/ServerTable.tsx";
import { pulseOf, sortedBy, type SortKey } from "../units/telemetry.ts";
import { needsAttention, unitView } from "../units/UnitState.tsx";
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
    return globalThis.localStorage.getItem(key) === "table" ? "table" : "cards";
  } catch {
    return "cards";
  }
};

interface Order {
  readonly key: SortKey;
  readonly rank: ReadonlyMap<string, number>;
}

const visibleUnits = (
  units: ReadonlyArray<Schemas["Unit"]>,
  needle: string,
  urgent: boolean,
  order: Order | null,
) => {
  const matches = units.filter((unit) => {
    if (urgent && !needsAttention(unit)) return false;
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
  const [urgent, setUrgent] = useState(false);
  const filter = (value: string, attentionOnly = urgent) => {
    setQuery(value);
    setUrgent(attentionOnly);
    rankBy(sort);
  };
  const needle = query.trim().toLowerCase();
  const attention = units.filter(needsAttention).length;
  const shown = visibleUnits(units, needle, urgent, order);
  const openFirst = () => {
    const [unit] = shown;
    if (needle !== "" && unit !== undefined) navigate(paths.server(org, unit.id));
  };

  return (
    <section
      className="@container flex min-w-0 flex-col max-md:pb-8 md:-mt-2 md:gap-3"
      aria-label="Servers"
    >
      <PulseStrip pulse={pulseOf(units, histories)} sort={sort} onSort={rankBy} />
      <div className="flex items-center gap-2 max-md:border-b max-md:px-4 max-md:py-2.5 md:mt-1 md:@xl:mt-2">
        <h2 className="mr-auto hidden items-center gap-2 text-lg font-heading tracking-heading md:@lg:flex">
          Servers
          <span className="text-sm font-normal text-muted-foreground tabular-nums">
            {shown.length}
          </span>
        </h2>
        <span className="sr-only" role="status">
          {shown.length > 0 ? serverCount(shown.length) : ""}
        </span>
        <AttentionFilter
          attention={attention}
          urgent={urgent}
          toggle={() => filter(query, !urgent)}
        />
        <QuickFilter
          label="Filter by name or status"
          className="flex-1 max-md:h-10 md:@lg:max-w-60 max-md:[&_button]:size-10"
          value={query}
          onChange={filter}
          onOpenFirst={openFirst}
        />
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
      </div>
      {shown.length === 0 ? (
        <p
          role="status"
          className="px-4 py-6 text-center text-sm wrap-anywhere text-muted-foreground"
        >
          {urgent && attention === 0
            ? "No servers need attention."
            : `No servers match “${query.trim()}”.`}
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
  attention,
  urgent,
  toggle,
}: {
  readonly attention: number;
  readonly urgent: boolean;
  readonly toggle: () => void;
}) {
  return (
    <>
      {" "}
      {attention > 0 || urgent ? (
        <Tooltip content={urgent ? "Show all statuses" : "Show servers that need attention"}>
          <Button
            variant="ghost"
            className="gap-1 px-2 text-warning-foreground aria-pressed:bg-warning/15 max-md:h-10"
            aria-label={`Needs attention, ${serverCount(attention)}`}
            aria-pressed={urgent}
            onClick={toggle}
          >
            <TriangleAlert /> {attention}{" "}
            <span className="hidden md:@2xl:inline">
              need{attention === 1 ? "s" : ""} attention
            </span>
          </Button>
        </Tooltip>
      ) : null}
    </>
  );
}
