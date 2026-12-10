import { Bytes, CpuSet } from "@alloco/contract/pure";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { CircleX, LoaderCircle, Play, TriangleAlert } from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { metricsQuery, unitRunsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { nodeCoresQuery } from "../api/node.ts";
import { historyQuery } from "../api/operations.ts";
import { volumeUsageQuery } from "../api/storage.ts";
import { Feed } from "../history/Feed.tsx";
import { CardLinkHeader } from "../navigation/CardLinkHeader.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import type { Series } from "../ui/AreaChart.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Meter } from "../ui/Meter.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/reui/alert.tsx";
import { Card as Tile, CardContent } from "../ui/shadcn/card.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Duration, Time, useNow } from "../ui/Time.tsx";
import { cores } from "../ui/Usage.tsx";
import { ADDRESS_WORD, AddressLine, useAddressRead } from "./Addresses.tsx";
import { ImageCard } from "./ImageCard.tsx";
import { DeleteServerDialog, RecipeRunDialog } from "./Maintenance.tsx";
import {
  hasData,
  RANGES,
  readingsOf,
  statsOf,
  windowOf,
  type MetricWindow,
  type Range,
} from "./metrics.ts";
import { useUnitPower } from "./PowerControls.tsx";
import { RestartAlert, RestartNotes } from "./RestartNeeded.tsx";
import { outOfMemory } from "./runs.ts";
import { isActive, stateView } from "./UnitState.tsx";

/** Lazy-loads Recharts in a separate chunk because it outweighs the rest of the server page. */
const AreaChart = lazy(() =>
  import("../ui/AreaChart.tsx").then((module) => ({ default: module.AreaChart })),
);

type Unit = Schemas["Unit"];
type Sample = Schemas["MetricSample"];

function PowerButton({
  unit,
  verb,
  children,
}: {
  readonly unit: Unit;
  readonly verb: "start";
  readonly children: ReactNode;
}) {
  const gate = useCapability({ action: `power.${verb}`, targets: { unit: unit.id } });
  const power = useUnitPower(unit.id, verb);
  if (!gate.allowed) return null;
  return (
    <Button size="sm" loading={power.pending} disabled={power.locked} onClick={power.run}>
      {children}
    </Button>
  );
}

function SetupRetry({ unit }: { readonly unit: Unit }) {
  const app = unit.kind === "app";
  const gate = useCapability({
    action: app ? "power.start" : "power.update",
    targets: { unit: unit.id },
  });
  const start = useUnitPower(unit.id, "start");
  const [installing, setInstalling] = useState(false);
  return (
    <>
      <GatedButton
        gate={gate}
        size="sm"
        loading={start.pending}
        disabled={start.locked}
        onClick={app ? start.run : () => setInstalling(true)}
      >
        {app ? <Play /> : <Icon name="refresh" />}
        {app ? "Start" : "Install"}
      </GatedButton>
      {installing ? (
        <RecipeRunDialog unit={unit} verb="install" onClose={() => setInstalling(false)} />
      ) : null}
    </>
  );
}

function SetupActions({
  org,
  unit,
  setup,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly setup: NonNullable<Unit["setup"]>;
}) {
  const remove = useCapability({ action: "unit.delete", targets: { unit: unit.id } });
  const [open, setOpen] = useState<"steps" | "delete" | null>(null);
  const close = () => setOpen(null);
  return (
    <AlertAction className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" onClick={() => setOpen("steps")}>
        {setup.state === "needs_attention" ? "Resolve" : "View steps"}
      </Button>
      <GatedButton gate={remove} size="sm" variant="outline" onClick={() => setOpen("delete")}>
        <Icon name="trash" />
        Delete
      </GatedButton>
      {setup.state === "needs_attention" ? null : <SetupRetry unit={unit} />}
      {open === "steps" ? (
        <Dialog
          open
          side="right"
          title="Setup"
          onClose={close}
          footer={<Button onClick={close}>Close</Button>}
        >
          <OperationDetail operation={setup.operationId} />
        </Dialog>
      ) : null}
      {open === "delete" ? <DeleteServerDialog org={org} unit={unit} onClose={close} /> : null}
    </AlertAction>
  );
}

type Unfinished = NonNullable<Unit["setup"]> & {
  readonly state: "needs_attention" | "failed" | "cancelled";
};

const UNFINISHED = {
  needs_attention: { variant: "warning", Glyph: TriangleAlert, title: "Setup needs attention" },
  failed: { variant: "destructive", Glyph: CircleX, title: "Setup failed" },
  cancelled: { variant: "destructive", Glyph: CircleX, title: "Setup cancelled" },
} as const satisfies Record<Unfinished["state"], unknown>;

const isUnfinished = (setup: Unit["setup"]): setup is Unfinished =>
  setup !== null && setup.state in UNFINISHED;

function SetupAlert({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const { setup } = unit;
  if (!isUnfinished(setup)) return null;
  const { variant, Glyph, title } = UNFINISHED[setup.state];
  return (
    <Alert variant={variant}>
      <Glyph />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        {setup.error === null ? null : <p className="wrap-anywhere">{setup.error}</p>}
        <p className="text-xs text-muted-foreground">
          <Time at={setup.at} />
        </p>
      </AlertDescription>
      <SetupActions org={org} unit={unit} setup={setup} />
    </Alert>
  );
}

function MemoryAlert({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- the alert only adds a hint; History shows the runs and their failure.
  const runs = useInfiniteQuery(unitRunsQuery(unit.id)).data?.pages[0]?.runs ?? [];
  const edit = useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } });
  if (!outOfMemory(runs)) return null;
  const limit = Bytes.format(unit.limits.memoryMiB * Bytes.MiB);
  return (
    <Alert variant="destructive">
      <CircleX />
      <AlertTitle>Ran out of memory</AlertTitle>
      <AlertDescription>
        This server used all of its {limit} memory limit and was stopped.{" "}
        {edit.allowed
          ? "Give it more memory in Settings."
          : "Ask someone who manages this server to give it more memory."}
      </AlertDescription>
      {edit.allowed ? (
        <AlertAction>
          <Button size="sm" onClick={() => navigate(paths.server(org, unit.id, "settings"))}>
            <Icon name="memory" />
            Change memory
          </Button>
        </AlertAction>
      ) : null}
    </Alert>
  );
}

/** The pins the node no longer offers; `null` until its cores are read. */
const gonePins = (unit: Unit, map: Schemas["NodeCores"] | undefined) => {
  if (map === undefined) return null;
  const offered = new Set(map.cores.map((use) => use.core));
  return (unit.cpuPins ?? []).filter((core) => !offered.has(core));
};

function PinsGoneAlert({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const edit = useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } });
  const gone = gonePins(unit, useQuery(nodeCoresQuery).data);
  // The node offers every pinned core again, as after a VM grew back: starting needs no edit.
  const back = gone !== null && gone.length === 0;
  return (
    <Alert variant="destructive">
      <CircleX />
      <AlertTitle>Pinned cores are no longer available</AlertTitle>
      <AlertDescription>
        {gone === null || back
          ? ""
          : `${gone.length === 1 ? "Core" : "Cores"} ${CpuSet.format(gone)} ${gone.length === 1 ? "is" : "are"} gone from this node. `}
        alloco stopped starting it.{" "}
        {back
          ? "The node offers its cores again: start it, or edit its pins."
          : edit.allowed
            ? "Edit its pins in Settings: it stays stopped until you start it."
            : "Ask someone who manages this server to edit its pins."}
      </AlertDescription>
      <AlertAction>
        {back ? (
          <PowerButton unit={unit} verb="start">
            <Play />
            Start
          </PowerButton>
        ) : null}
        {edit.allowed ? (
          <Button size="sm" onClick={() => navigate(paths.server(org, unit.id, "settings"))}>
            <Icon name="cpu" />
            Edit pins
          </Button>
        ) : null}
      </AlertAction>
    </Alert>
  );
}

export function HaltedAlert({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  if (unit.observedState !== "halted") return null;
  if (unit.runtime.haltedReason === "pins_unavailable") {
    return <PinsGoneAlert org={org} unit={unit} />;
  }
  return (
    <Alert variant="destructive">
      <CircleX />
      <AlertTitle>{unit.runtime.cause ?? "Halted after repeated crashes"}</AlertTitle>
      <AlertDescription>
        This server crashed 3 times within 10 minutes, so alloco stopped restarting it.
      </AlertDescription>
      <AlertAction>
        <PowerButton unit={unit} verb="start">
          <Play />
          Start
        </PowerButton>
      </AlertAction>
    </Alert>
  );
}

function StoppedAlert({ unit }: { readonly unit: Unit }) {
  const unasked = unit.observedState === "stopped" && unit.wantedState === "running";
  if (!unasked || unit.runtime.cause === null) return null;
  return (
    <Alert variant="warning">
      <TriangleAlert />
      <AlertTitle>Stopped unexpectedly</AlertTitle>
      <AlertDescription>
        <p>{unit.runtime.cause}</p>
        {unit.runtime.observedAt === null ? null : (
          <p className="text-xs text-muted-foreground">
            <Time at={unit.runtime.observedAt} />
          </p>
        )}
      </AlertDescription>
    </Alert>
  );
}

function WaitingAlert({ unit }: { readonly unit: Unit }) {
  if (unit.observedState !== "waiting") return null;
  return (
    <Alert variant="info">
      <LoaderCircle className="animate-spin motion-reduce:animate-none" />
      <AlertTitle>{unit.runtime.cause ?? "Waiting for dependencies to start"}</AlertTitle>
    </Alert>
  );
}

/** Volumes belong to the project: someone invited to one server sees its mounts but not their usage. */
const useDisk = (unit: Unit) => {
  const mounts = unit.config?.mounts ?? [];
  const project = useCapability({
    action: "config.read",
    targets: { scope: `project:${unit.projectId}` },
  });
  const usages = useQueries({
    queries: mounts.map((mount) => ({
      ...volumeUsageQuery(mount.volumeId),
      enabled: project.allowed,
    })),
    combine: (results) => results.map((result) => result.data?.usage),
  });
  const known = usages.filter((usage) => usage !== undefined);
  if (project.state === "denied") return null;
  return {
    volumes: mounts.length,
    used: known.reduce((total, usage) => total + usage.bytesUsed, 0),
    cap: known.reduce((total, usage) => total + usage.capBytes, 0),
  };
};

function StatCard({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <Tile size="sm">
      <CardContent className="flex flex-1 flex-col gap-3">
        <span className="text-sm text-muted-foreground">{label}</span>
        {children}
      </CardContent>
    </Tile>
  );
}

function Stats({ unit, last }: { readonly unit: Unit; readonly last: Sample | undefined }) {
  const view = stateView(unit.observedState);
  const started = unit.observedState === "running" ? unit.runtime.startedAt : null;
  const seen = unit.runtime.observedAt;
  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
      {statsOf(unit, last, useDisk(unit)).map((stat) => (
        <StatCard key={stat.label} label={stat.label}>
          <div className="flex flex-wrap items-baseline gap-x-1.5">
            <span className="text-xl font-medium tracking-tight whitespace-nowrap tabular-nums sm:text-2xl">
              {stat.value}
            </span>
            <span className="text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              {stat.of}
            </span>
          </div>
          <Meter value={stat.part} max={1} label={stat.label} className="mt-auto" />
        </StatCard>
      ))}
      <StatCard label={started === null ? view.label : "Uptime"}>
        {started === null ? (
          <span className="text-lg font-medium tracking-tight">
            {seen === null ? (
              "Not seen yet"
            ) : (
              <>
                Last seen <Time at={seen} />
              </>
            )}
          </span>
        ) : (
          <span className="text-xl font-medium tracking-tight whitespace-nowrap tabular-nums sm:text-2xl">
            <Duration since={started} />
          </span>
        )}
        <div className="mt-auto h-1.5" />
      </StatCard>
    </div>
  );
}

type Height = "h-36" | "h-44";

function ChartCard({
  title,
  legend,
  height,
  children,
}: {
  readonly title: string;
  readonly height: Height;
  readonly legend: ReadonlyArray<{
    readonly label: string;
    readonly figure: string;
    readonly tone: string;
  }>;
  readonly children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader
        title={title}
        actions={
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            {legend.map((item) => (
              <span key={item.label} className="flex items-center gap-1.5">
                <span aria-hidden className={cn("size-2 rounded-xs", item.tone)} />
                <span className="text-muted-foreground">{item.label}</span>
                <span className="tabular-nums">{item.figure}</span>
              </span>
            ))}
          </div>
        }
      />
      <CardBody>
        <Suspense fallback={<div className={height} />}>{children}</Suspense>
      </CardBody>
    </Card>
  );
}

const coresAxis = (value: number) => (value === 0 ? "0" : cores(value));
const coresExact = (value: number) => `${value.toFixed(2)} cores`;
const rate = (value: number) => `${Bytes.format(value)}/s`;
const perSecond = (value: number | null | undefined) =>
  value === null || value === undefined ? "–" : rate(value);
const TONE = {
  1: "bg-chart-1",
  2: "bg-chart-2",
  3: "bg-chart-3",
  4: "bg-chart-4",
  5: "bg-chart-5",
};
const ceilingOf = (series: ReadonlyArray<Series>) =>
  Math.max(1024, ...series.flatMap((each) => each.values.filter((value) => value !== null)));

function RateChart({
  title,
  series,
  seconds,
  endAtMs,
  words,
}: {
  readonly title: string;
  readonly series: readonly [Series, Series];
  readonly seconds: number;
  readonly endAtMs: number;
  readonly words: string;
}) {
  return (
    <ChartCard
      title={title}
      height="h-36"
      legend={series.map((each) => ({
        label: each.label,
        figure: perSecond(each.values.at(-1)),
        tone: TONE[each.tone],
      }))}
    >
      <AreaChart
        series={series}
        axis={{ max: ceilingOf(series), format: Bytes.format }}
        seconds={seconds}
        endAtMs={endAtMs}
        label={`${title} over ${words}`}
        className="h-36"
      />
    </ChartCard>
  );
}

function NoGraphs({ children }: { readonly children: ReactNode }) {
  return (
    <Card>
      <div className="flex min-h-16 items-center justify-center text-sm text-muted-foreground">
        {children}
      </div>
    </Card>
  );
}

function Graphs({
  unit,
  window,
  range,
  endAtMs,
}: {
  readonly unit: Unit;
  readonly window: MetricWindow;
  readonly range: Range;
  readonly endAtMs: number;
}) {
  if (!hasData(window)) {
    return <NoGraphs>{isActive(unit.observedState) ? "No metrics yet" : "Not running"}</NoGraphs>;
  }
  const cpus = unit.limits.cpuMillis / 1000;
  const memory = unit.limits.memoryMiB * Bytes.MiB;
  const { seconds, words } = RANGES[range];
  return (
    <>
      <ChartCard
        title="CPU & memory"
        height="h-44"
        legend={[
          { label: "CPU", figure: `of ${cores(cpus)}`, tone: "bg-chart-1" },
          { label: "Memory", figure: `of ${Bytes.format(memory)}`, tone: "bg-chart-2" },
        ]}
      >
        <AreaChart
          series={[
            {
              key: "cpu",
              label: "CPU",
              tone: 1,
              values: window.cpuCores,
              format: coresExact,
              of: cpus,
            },
            {
              key: "memory",
              label: "Memory",
              tone: 2,
              axis: "right",
              values: window.memoryBytes,
              format: (value) => Bytes.format(value, 2),
              of: memory,
            },
          ]}
          axis={{ max: cpus, format: coresAxis, tone: 1 }}
          rightAxis={{ max: memory, format: Bytes.format, tone: 2 }}
          seconds={seconds}
          endAtMs={endAtMs}
          label={`CPU and memory usage over ${words}`}
          className="h-44"
        />
      </ChartCard>
      <div className="grid gap-6 lg:grid-cols-2">
        <RateChart
          title="Network I/O"
          seconds={seconds}
          endAtMs={endAtMs}
          words={words}
          series={[
            { key: "rx", label: "In", tone: 3, values: window.rx, format: rate },
            { key: "tx", label: "Out", tone: 4, values: window.tx, format: rate },
          ]}
        />
        <RateChart
          title="Disk I/O"
          seconds={seconds}
          endAtMs={endAtMs}
          words={words}
          series={[
            { key: "read", label: "Read", tone: 5, values: window.read, format: rate },
            { key: "write", label: "Write", tone: 1, values: window.write, format: rate },
          ]}
        />
      </div>
    </>
  );
}

function Metrics({ unit }: { readonly unit: Unit }) {
  const metrics = useQuery(metricsQuery(unit.id));
  const [range, setRange] = useState<Range>("1m");
  const now = useNow();
  const data = metrics.data?.metrics;
  const newest = data?.samples.at(-1);
  const end =
    isActive(unit.observedState) && newest !== undefined ? Date.parse(newest.sampledAt) : now;
  const window = windowOf(data === undefined ? [] : readingsOf(data), range, end);
  return (
    <>
      <div className="-mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">Usage</h2>
        <Pills
          label="Time range"
          value={range}
          choices={Object.values(RANGES)}
          onChange={setRange}
        />
      </div>
      {data !== undefined ? (
        <Graphs unit={unit} window={window} range={range} endAtMs={end} />
      ) : metrics.isError ? (
        <ProblemBanner
          error={metrics.error}
          title="Could not load metrics"
          onRetry={() => void metrics.refetch()}
          retrying={metrics.isFetching}
        />
      ) : (
        <NoGraphs>
          <Spinner />
        </NoGraphs>
      )}
    </>
  );
}

const reachOf = (address: {
  readonly kind: "domain" | "port" | "inside";
  readonly protocol: string | null;
}) => {
  if (address.kind === "domain") return "Public (HTTPS)";
  if (address.kind === "port") return `Public (${(address.protocol ?? "tcp").toUpperCase()})`;
  return ADDRESS_WORD.inside;
};

function AddressesCard({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const network = useCapability({ action: "network.read", targets: { scope: `unit:${unit.id}` } });
  const { addresses, failure } = useAddressRead(unit, network.allowed);
  return (
    <Card>
      <CardLinkHeader to={paths.server(org, unit.id, "network")}>Addresses</CardLinkHeader>
      {failure === null ? null : (
        <ProblemBanner
          className="m-4 mb-0"
          title="Some addresses could not be loaded"
          error={failure.error}
          onRetry={failure.retry}
        />
      )}
      <ul className="divide-y">
        {addresses.map((address) => (
          <li key={address.text} className="flex flex-col gap-0.5 px-4 py-3">
            <AddressLine address={address} />
            <span className="pl-5 text-sm text-muted-foreground">{reachOf(address)}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Activity({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const history = useInfiniteQuery(historyQuery(`unit:${unit.id}`));
  return (
    <Card>
      <CardLinkHeader to={paths.server(org, unit.id, "history")}>Activity</CardLinkHeader>
      <CardBody>
        <Loaded query={history}>
          {(data) => (
            <Feed
              entries={data.pages.flatMap((page) => page.entries).slice(0, 5)}
              units={new Map([[unit.id, { name: unit.name, org }]])}
              here={unit.id}
            />
          )}
        </Loaded>
      </CardBody>
    </Card>
  );
}

export function Overview({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const metrics = useQuery(metricsQuery(unit.id));
  const last = isActive(unit.observedState)
    ? metrics.data?.metrics.samples.findLast((sample) => sample.runId === unit.runtime.runId)
    : undefined;
  return (
    <>
      <SetupAlert org={org} unit={unit} />
      <MemoryAlert org={org} unit={unit} />
      <HaltedAlert org={org} unit={unit} />
      <StoppedAlert unit={unit} />
      <WaitingAlert unit={unit} />
      <RestartAlert unit={unit} />
      <RestartNotes unit={unit} />
      <Stats unit={unit} last={last} />
      <Metrics unit={unit} />
      <div className="grid gap-6 lg:grid-cols-2">
        <ImageCard org={org} unit={unit} />
        <AddressesCard org={org} unit={unit} />
      </div>
      <Activity org={org} unit={unit} />
    </>
  );
}
