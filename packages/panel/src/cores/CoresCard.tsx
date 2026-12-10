import { CpuSet } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";

import { nodeCoresQuery } from "../api/node.ts";
import { Card, CardBody, CardHeader, Detail } from "../ui/Card.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Alert, AlertDescription } from "../ui/reui/alert.tsx";
import { CoreGrid, HATCHED, inksOf, MapCell } from "./CoreGrid.tsx";
import {
  describeCore,
  idsOf,
  legendOf,
  type Legend,
  type NodeCores,
  tallyOf,
  type Tally,
  coreUse,
} from "./coreMap.ts";

const listed = (cores: ReadonlyArray<number>) =>
  cores.length === 1 ? `Core ${cores[0]}` : `Cores ${CpuSet.format(cores).replaceAll(",", ", ")}`;

function Oversubscribed({ cores }: { readonly cores: ReadonlyArray<number> }) {
  if (cores.length === 0) return null;
  return (
    <Alert variant="warning">
      <TriangleAlert />
      <AlertDescription>
        {listed(cores)} {cores.length === 1 ? "runs" : "each run"} more than one server: they
        compete for it whatever their CPU limits say.
      </AlertDescription>
    </Alert>
  );
}

function Counts({ tally }: { readonly tally: Tally }) {
  return (
    <dl className="grid grid-cols-3 gap-4 sm:w-fit sm:gap-10">
      <Detail label="Pinned">{tally.pinned}</Detail>
      <Detail label="Free">{tally.free}</Detail>
      <Detail label="Shared">{tally.shared}</Detail>
    </dl>
  );
}

function Swatch({ ink }: { readonly ink: string | null }) {
  return (
    <span
      aria-hidden
      className="size-3 shrink-0 rounded-xs ring-1 ring-border"
      style={
        ink === null ? { ...HATCHED, backgroundColor: "var(--muted)" } : { backgroundColor: ink }
      }
    />
  );
}

function Key({
  legend,
  hidden,
}: {
  readonly legend: ReadonlyArray<Legend>;
  readonly hidden: boolean;
}) {
  if (legend.length === 0 && !hidden) {
    return (
      <p className="text-sm text-muted-foreground">
        No server is pinned: each may run on any core.
      </p>
    );
  }
  return (
    <ul aria-label="Pinned servers" className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
      {legend.map((entry) => (
        <li key={entry.unit.unitId} className="flex min-w-0 items-center gap-2">
          <Swatch ink={entry.ink} />
          <span className="min-w-0 truncate">
            <span className="text-muted-foreground">{entry.unit.projectName}/</span>
            {entry.unit.name}
          </span>
          <span className="font-mono text-xs text-muted-foreground">
            {CpuSet.format(entry.cores)}
          </span>
          {entry.unit.running ? null : (
            <span className="text-xs text-muted-foreground">stopped</span>
          )}
        </li>
      ))}
      {hidden ? (
        <li className="flex items-center gap-2">
          <Swatch ink={null} />
          <span className="text-muted-foreground">Another organisation</span>
        </li>
      ) : null}
    </ul>
  );
}

export function CoreMap({ map }: { readonly map: NodeCores }) {
  const [selected, setSelected] = useState<number | null>(null);
  const legend = legendOf(map);
  const inks = inksOf(legend);
  const tally = tallyOf(map);
  const chosen = selected === null ? undefined : coreUse(map, selected);
  return (
    <div className="flex flex-col gap-4">
      <Counts tally={tally} />
      <Oversubscribed cores={tally.oversubscribed} />
      <CoreGrid
        cores={idsOf(map)}
        siblings={map.siblings}
        label="Cores"
        cell={(core, size) => {
          const use = coreUse(map, core);
          return use === undefined ? null : (
            <MapCell
              key={core}
              use={use}
              count={map.count}
              size={size}
              inks={inks}
              selected={selected === core}
              onSelect={() => setSelected(selected === core ? null : core)}
            />
          );
        }}
      />
      <p aria-live="polite" className="min-h-5 text-xs text-muted-foreground">
        {chosen === undefined ? "Select a core to see what is pinned to it." : describeCore(chosen)}
      </p>
      <Key legend={legend} hidden={tally.hidden} />
    </div>
  );
}

/** The node's cores, coloured by the servers pinned to each, for whoever reads the node. */
export function CoresCard() {
  const cores = useQuery(nodeCoresQuery);
  const count = cores.data?.count;
  return (
    <Card>
      <CardHeader
        title={
          <>
            <Icon name="cpu" className="text-muted-foreground" />
            Cores
          </>
        }
        count={count}
        description={
          cores.data?.siblings === undefined
            ? "What each logical core has pinned to it."
            : "What each logical core has pinned to it. Framed cores share a physical core."
        }
      />
      <CardBody>
        <Loaded query={cores}>{(map) => <CoreMap map={map} />}</Loaded>
      </CardBody>
    </Card>
  );
}
