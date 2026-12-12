import { Bytes } from "@alloco/contract/pure";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { CircleX, LoaderCircle, Play, TriangleAlert } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { metricsQuery, unitRunsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { historyQuery } from "../api/operations.ts";
import { volumeUsageQuery } from "../api/storage.ts";
import { Feed } from "../history/Feed.tsx";
import { summarize } from "../history/timeline.ts";
import { CardLinkHeader } from "../navigation/CardLinkHeader.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody } from "../ui/Card.tsx";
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
import { Sparkline, TONE, type Line } from "../ui/Sparkline.tsx";
import { dayHeading, Duration, Time, useNow } from "../ui/Time.tsx";
import { cores } from "../ui/Usage.tsx";
import { ADDRESS_WORD, AddressLine, useAddressRead } from "./Addresses.tsx";
import { useRecent } from "./freshness.ts";
import { ImageCard } from "./ImageCard.tsx";
import { DeleteServerDialog, RecipeRunDialog } from "./Maintenance.tsx";
import {
  alignedEnd,
  currentOf,
  hasPoints,
  nextCeiling,
  peakOf,
  pointsOf,
  RANGES,
  readingsOf,
  statsOf,
  type MetricPoints,
  type Range,
} from "./metrics.ts";
import { useUnitPower } from "./PowerControls.tsx";
import { RestartAlert, RestartNotes } from "./RestartNeeded.tsx";
import { outOfMemory } from "./runs.ts";
import { isActive, stateView } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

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
    <AlertAction>
      <Button size="sm" loading={power.pending} disabled={power.locked} onClick={power.run}>
        {children}
      </Button>
    </AlertAction>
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
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- the alert only adds a hint; Activity shows the runs and their failure.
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

function HaltedAlert({ unit }: { readonly unit: Unit }) {
  if (unit.observedState !== "halted") return null;
  return (
    <Alert variant="destructive">
      <CircleX />
      <AlertTitle>{unit.runtime.cause ?? "Halted after repeated crashes"}</AlertTitle>
      <AlertDescription>
        This server crashed 3 times within 10 minutes, so alloco stopped restarting it.
      </AlertDescription>
      <PowerButton unit={unit} verb="start">
        <Play />
        Start
      </PowerButton>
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

function StatCard({
  label,
  legend,
  chart,
  className,
  children,
}: {
  readonly label: string;
  readonly legend?: ReactNode;
  readonly chart?: ReactNode;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Tile size="sm" className={className}>
      <CardContent className="flex flex-col gap-1.5">
        <span className="text-sm text-muted-foreground">{label}</span>
        {children}
        {legend}
      </CardContent>
      {chart === undefined ? null : <div className="mt-auto -mb-(--card-spacing)">{chart}</div>}
    </Tile>
  );
}

function Figure({ value, of }: { readonly value: string; readonly of?: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-1.5">
      <span className="text-xl font-medium tracking-tight whitespace-nowrap tabular-nums sm:text-2xl">
        {value}
      </span>
      {of === undefined ? null : (
        <span className="text-sm whitespace-nowrap text-muted-foreground tabular-nums">{of}</span>
      )}
    </div>
  );
}

/** Each line's current value, beside its colour. */
function Legend({
  lines,
  values,
}: {
  readonly lines: ReadonlyArray<Line>;
  readonly values: ReadonlyArray<number | null>;
}) {
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      {lines.map((line, index) => {
        const value = values[index] ?? null;
        return (
          <span key={line.key} className="flex items-center gap-1.5 whitespace-nowrap">
            <span aria-hidden className={cn("size-2 rounded-xs", TONE[line.tone])} />
            <span className="text-muted-foreground">{line.label}</span>
            <span className="tabular-nums">{value === null ? "–" : line.format(value)}</span>
          </span>
        );
      })}
    </span>
  );
}

const CHART = "h-24";

/** What a card's chart area says while it has nothing to draw. */
function Quiet({ children }: { readonly children: ReactNode }) {
  return (
    <div
      className={cn(
        "flex items-center justify-center border-t border-dashed border-border/60 text-xs text-muted-foreground",
        CHART,
      )}
    >
      {children}
    </div>
  );
}

const coresExact = (value: number) => `${value.toFixed(2)} cores`;
const rate = (value: number) => `${Bytes.format(value)}/s`;
const LAG_MS = 2_500;
/** How long a rate chart's peak must stay low before its ceiling drops. */
const HOLD_MS = 4_000;

interface Plot {
  readonly seconds: number;
  /** How far apart the drawn points are. */
  readonly stepMs: number;
  readonly words: string;
  readonly end: number;
  readonly live: boolean;
  readonly stamp: (at: number) => string;
  /** Says why there is nothing to draw, or `null` when there is. */
  readonly quiet: ReactNode;
}

function Chart({
  plot,
  lines,
  max,
  label,
  ceiling,
}: {
  readonly plot: Plot;
  readonly lines: ReadonlyArray<Line>;
  readonly max: number;
  readonly label: string;
  readonly ceiling: string;
}) {
  if (!lines.some((line) => hasPoints(line.points))) return <Quiet>{plot.quiet}</Quiet>;
  return (
    <Sparkline
      lines={lines}
      max={max}
      seconds={plot.seconds}
      end={plot.end}
      live={plot.live}
      lagMs={LAG_MS}
      stepMs={plot.stepMs}
      label={`${label} over ${plot.words}`}
      ceiling={ceiling}
      stamp={plot.stamp}
      className={CHART}
    />
  );
}

const stampOf = (range: Range) => {
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    ...(range === "1m" ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  });
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
  return range === "7d"
    ? (at: number) => `${day.format(at)} ${time.format(at)}`
    : (at: number) => time.format(at);
};

const CLOCK = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });

/** When the server started, by the clock: the uptime beside it already says how long ago. */
function StartedAt({ at }: { readonly at: string }) {
  const day = dayHeading(at, useNow());
  return (
    <span className="text-sm text-muted-foreground">
      Started{" "}
      {day === null || day.isToday
        ? null
        : `${day.label === "Yesterday" ? "yesterday" : day.label} `}
      at{" "}
      <time dateTime={at} className="tabular-nums">
        {CLOCK.format(Date.parse(at))}
      </time>
    </span>
  );
}

/** Alone on its row below 1440 px, so it lays out sideways there rather than as a tall column. */
function UptimeCard({ unit, className }: { readonly unit: Unit; readonly className?: string }) {
  const view = stateView(unit.observedState);
  const started = unit.observedState === "running" ? unit.runtime.startedAt : null;
  const seen = unit.runtime.observedAt;
  return (
    <Tile size="sm" className={className}>
      <CardContent className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1.5 min-[90rem]:flex-col min-[90rem]:flex-nowrap min-[90rem]:items-start">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm text-muted-foreground">
            {started === null ? view.label : "Uptime"}
          </span>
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
        </div>
        {started === null ? null : <StartedAt at={started} />}
      </CardContent>
    </Tile>
  );
}

/** A rate chart's ceiling for the peak it shows, held through dips; starts over for a new range. */
const useCeiling = (
  range: Range,
  plot: Plot,
  ...columns: ReadonlyArray<ReadonlyArray<{ readonly at: number; readonly value: number | null }>>
) => {
  const from = plot.end - plot.seconds * 1000 - (plot.live ? LAG_MS : 0);
  const [held, setHeld] = useState<{ readonly range: Range; readonly ceiling: number } | null>(
    null,
  );
  const ceiling = nextCeiling(
    held?.range === range ? held.ceiling : null,
    peakOf(from, ...columns),
    peakOf(from - HOLD_MS, ...columns),
  );
  if (held?.range !== range || held.ceiling !== ceiling) setHeld({ range, ceiling });
  return ceiling;
};

const sumOf = (values: ReadonlyArray<number | null>) =>
  values.every((value) => value === null)
    ? null
    : values.reduce<number>((total, value) => total + (value ?? 0), 0);

function Cards({
  unit,
  current,
  range,
  points,
  plot,
}: {
  readonly unit: Unit;
  readonly current: ReturnType<typeof currentOf>;
  readonly range: Range;
  readonly points: MetricPoints;
  readonly plot: Plot;
}) {
  const cpus = unit.limits.cpuMillis / 1000;
  const memory = unit.limits.memoryMiB * Bytes.MiB;
  const [cpu, ram, disk] = statsOf(unit, current?.sample, useDisk(unit));
  const live = current?.values;
  const network: ReadonlyArray<Line> = [
    { key: "rx", label: "In", tone: 3, points: points.rx, format: rate },
    { key: "tx", label: "Out", tone: 4, points: points.tx, format: rate },
  ];
  const io: ReadonlyArray<Line> = [
    { key: "read", label: "Read", tone: 5, points: points.read, format: rate },
    { key: "write", label: "Write", tone: 1, points: points.write, format: rate },
  ];
  const netMax = useCeiling(range, plot, points.rx, points.tx);
  const ioMax = useCeiling(range, plot, points.read, points.write);
  const throughput = [live?.rx ?? null, live?.tx ?? null];
  const transfer = [live?.read ?? null, live?.write ?? null];
  const total = sumOf(throughput);
  return (
    <div className="grid gap-4 sm:grid-cols-2 min-[90rem]:grid-cols-5">
      <StatCard
        label="CPU"
        chart={
          <Chart
            plot={plot}
            max={cpus}
            ceiling={cores(cpus)}
            label="CPU usage"
            lines={[
              {
                key: "cpu",
                label: "CPU",
                tone: 1,
                points: points.cpuCores,
                format: (value) => `${coresExact(value)} (${Math.round((value / cpus) * 100)}%)`,
              },
            ]}
          />
        }
      >
        <Figure value={cpu?.value ?? "–"} of={cpu?.of ?? `of ${cores(cpus)}`} />
      </StatCard>
      <StatCard
        label="Memory"
        chart={
          <Chart
            plot={plot}
            max={memory}
            ceiling={Bytes.format(memory)}
            label="Memory usage"
            lines={[
              {
                key: "memory",
                label: "Memory",
                tone: 2,
                points: points.memoryBytes,
                format: (value) =>
                  `${Bytes.format(value, 2)} (${Math.round((value / memory) * 100)}%)`,
              },
            ]}
          />
        }
      >
        <Figure value={ram?.value ?? "–"} of={ram?.of ?? `of ${Bytes.format(memory)}`} />
      </StatCard>
      <StatCard
        label="Network"
        legend={<Legend lines={network} values={throughput} />}
        chart={
          <Chart
            plot={plot}
            max={netMax}
            ceiling={rate(netMax)}
            label="Network I/O"
            lines={network}
          />
        }
      >
        <Figure value={total === null ? "–" : rate(total)} of="in + out" />
      </StatCard>
      <StatCard
        label="Disk"
        legend={
          <>
            <Legend lines={io} values={transfer} />
            {disk === undefined || disk.of === "no volumes" ? null : (
              <Meter value={disk.part} max={1} label="Disk" className="mt-0.5" />
            )}
          </>
        }
        chart={<Chart plot={plot} max={ioMax} ceiling={rate(ioMax)} label="Disk I/O" lines={io} />}
      >
        {disk === undefined ? (
          <Figure value="–" of="usage hidden" />
        ) : (
          <Figure value={disk.value} of={disk.of} />
        )}
      </StatCard>
      <UptimeCard unit={unit} className="sm:col-span-2 min-[90rem]:col-span-1" />
    </div>
  );
}

function Usage({ unit }: { readonly unit: Unit }) {
  const metrics = useQuery(metricsQuery(unit.id));
  const [range, setRange] = useState<Range>("1m");
  const now = useNow();
  const data = metrics.data?.metrics;
  const newest = data?.samples.at(-1);
  const active = isActive(unit.observedState);
  const latest = currentOf(data?.samples ?? [], active ? unit.runtime.runId : null);
  const fresh = useRecent(latest === undefined ? null : latest.sample.sampledAt);
  const current = fresh ? latest : undefined;
  const end = active && newest !== undefined ? Date.parse(newest.sampledAt) : now;
  const readings = data === undefined ? [] : readingsOf(data);
  const points = pointsOf(readings, range, end, LAG_MS + 10_000);
  const { seconds, words, points: count } = RANGES[range];
  const plot: Plot = {
    seconds,
    stepMs: range === "1m" ? (newest?.intervalMs ?? 2000) : (seconds * 1000) / count,
    words,
    end: range === "1m" ? end : alignedEnd(range, end),
    live: range === "1m" && active && newest !== undefined,
    stamp: stampOf(range),
    quiet:
      data === undefined && !metrics.isError ? (
        <Spinner />
      ) : active ? (
        "No metrics yet"
      ) : (
        "Not running"
      ),
  };
  return (
    <section aria-label="Usage" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">Usage</h2>
        <Pills
          label="Time range"
          value={range}
          choices={Object.values(RANGES)}
          onChange={setRange}
        />
      </div>
      <Cards unit={unit} current={current} range={range} points={points} plot={plot} />
      {metrics.isError ? (
        <ProblemBanner
          error={metrics.error}
          title="Could not load metrics"
          onRetry={() => void metrics.refetch()}
          retrying={metrics.isFetching}
        />
      ) : null}
    </section>
  );
}

const reachOf = (address: {
  readonly kind: "domain" | "port" | "inside";
  readonly protocol: string | null;
  readonly redirects: boolean;
}) => {
  if (address.kind === "domain") return address.redirects ? "Redirect (HTTPS)" : "Public (HTTPS)";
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
              entries={summarize(data.pages.flatMap((page) => page.entries)).slice(0, 5)}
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
  return (
    <>
      <SetupAlert org={org} unit={unit} />
      <MemoryAlert org={org} unit={unit} />
      <HaltedAlert unit={unit} />
      <StoppedAlert unit={unit} />
      <WaitingAlert unit={unit} />
      <RestartAlert unit={unit} />
      <RestartNotes unit={unit} />
      <Usage unit={unit} />
      <div className="grid gap-6 lg:grid-cols-2">
        <ImageCard org={org} unit={unit} />
        <AddressesCard org={org} unit={unit} />
      </div>
      <Activity org={org} unit={unit} />
    </>
  );
}
