import { Bytes } from "@alloco/contract/pure";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  ChevronDown,
  CircleX,
  LoaderCircle,
  Play,
  TriangleAlert,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { metricsQuery, unitRunsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { historyQuery } from "../api/operations.ts";
import { volumeUsageQuery } from "../api/storage.ts";
import { ConsolePreview } from "../console/ConsoleTab.tsx";
import { useConsolePin } from "../console/LogView.tsx";
import { RecentActivity } from "../history/Feed.tsx";
import { summarize } from "../history/timeline.ts";
import { CardLinkHeader } from "../navigation/CardLinkHeader.tsx";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/reui/alert.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Sparkline, TONE, type Line } from "../ui/Sparkline.tsx";
import { Clock, Time, useNow } from "../ui/Time.tsx";
import { cores, usageValueTone } from "../ui/Usage.tsx";
import { useRecent } from "./freshness.ts";
import { ImageCard } from "./ImageCard.tsx";
import { DeleteServerDialog, RecipeRunDialog } from "./Maintenance.tsx";
import {
  alignedEnd,
  currentOf,
  diskOf,
  hasPoints,
  nextCeiling,
  peakOf,
  pointsOf,
  RANGES,
  readingsOf,
  statsOf,
  type MetricPoints,
  type Stat,
  type Range,
  type UsageNotice,
  usageNoticeOf,
} from "./metrics.ts";
import { MobileConsolePreview, MobileOverviewLinks } from "./MobileOverviewSections.tsx";
import { useUnitPower } from "./PowerControls.tsx";
import { RestartNotes } from "./RestartNeeded.tsx";
import { outOfMemory } from "./runs.ts";
import { formatPair } from "./telemetry.ts";
import { isActive, isRunning, unexpectedStop } from "./UnitState.tsx";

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
    <AlertAction>
      <Button size="toolbar" loading={power.pending} disabled={power.locked} onClick={power.run}>
        {children}
      </Button>
    </AlertAction>
  );
}

export function SetupRetry({ unit }: { readonly unit: Unit }) {
  // A recipe's server retries its install; any other retries its start.
  const app = unit.recipeId === null;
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
  const edit = useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } });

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
      <AlertTitle className="line-clamp-none wrap-anywhere">
        {unit.runtime.cause ?? "Halted after repeated crashes"}
      </AlertTitle>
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
  const cause = unexpectedStop(unit);
  if (cause === null) return null;
  return (
    <Alert variant="warning">
      <TriangleAlert />
      <AlertTitle>Stopped unexpectedly</AlertTitle>
      <AlertDescription>
        <p className="wrap-anywhere">{cause}</p>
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
    combine: (results) =>
      results.map((result) => (result.isError ? undefined : result.data?.usage)),
  });
  return project.allowed && unit.config !== null ? diskOf(usages) : null;
};

function StatCard({
  label,
  detail,
  chart,
  children,
  warning,
  flat = false,
}: {
  readonly label: string;
  readonly detail: string;
  readonly chart: ReactNode;
  readonly children: ReactNode;
  readonly warning?: string | undefined;
  readonly flat?: boolean;
}) {
  const body = (
    <>
      <div
        className={cn(
          "flex justify-between gap-1 text-xs text-muted-foreground",
          flat ? "items-baseline px-3.5 pt-2.5" : "items-center px-2.5 pt-2 @xl:px-3",
        )}
      >
        <span className={cn("shrink-0", flat && "text-foreground/80")}>{label}</span>
        <span className={cn("truncate text-2xs", warning)}>{detail}</span>
      </div>
      <div
        className={cn(
          "leading-6 font-semibold tracking-tight whitespace-nowrap",
          flat ? "px-3.5 pt-0.5 pb-1 text-lg" : "px-2.5 text-base @xl:px-3 @xl:text-lg",
        )}
      >
        {children}
      </div>
      <div className="mt-auto">{chart}</div>
    </>
  );
  return flat ? (
    <div className="flex min-w-0 flex-col bg-card tabular-nums">{body}</div>
  ) : (
    <Card className="min-w-0 tabular-nums">{body}</Card>
  );
}

function Transfer({
  label,
  lines,
  values,
  note,
}: {
  readonly label: string;
  readonly lines: ReadonlyArray<Line>;
  readonly values: ReadonlyArray<number | null>;
  readonly note?: string | undefined;
}) {
  const total = sumOf(values);
  if (total === null && note === undefined) return <span className="flex h-6 items-center">–</span>;
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={350}
        // The hit zone grows sideways and up into the static label row, never down over the chart.
        className="relative -mx-1 flex h-6 w-fit items-center gap-1 rounded-md px-1 focus-ring transition-colors after:absolute after:-inset-x-1.5 after:-top-1.5 after:bottom-0 hover:bg-accent/60 any-pointer-coarse:after:-top-5"
      >
        <span className="sr-only">{label} breakdown, </span>
        {total === null ? "–" : rate(total)}
        <ChevronDown className="size-3 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        aria-label={`${label} breakdown`}
        align="start"
        className="w-fit gap-2 px-3 py-2"
      >
        <dl className="grid grid-cols-label-value gap-x-4 gap-y-1 text-xs tabular-nums">
          {lines.map((line, index) => {
            const value = values[index] ?? null;
            return (
              <div key={line.key} className="contents">
                <dt className="flex items-center gap-1.5 text-muted-foreground">
                  <span aria-hidden className={cn("size-2 rounded-xs", TONE[line.tone])} />
                  {line.label}
                </dt>
                <dd className="text-right font-mono">
                  {value === null ? "–" : line.format(value)}
                </dd>
              </div>
            );
          })}
        </dl>
        {note === undefined ? null : (
          <p className="border-t pt-2 text-xs text-muted-foreground">{note}</p>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * What the current run has sent and received. A server on the host's network reports no counters,
 * so nothing at all reads as unknown rather than as a silent server.
 */
const sentOf = (sample: Sample | undefined) => {
  const rx = sample?.rxBytesTotal ?? 0;
  const tx = sample?.txBytesTotal ?? 0;
  if (rx + tx === 0) return { detail: "in + out", note: undefined };
  return {
    detail: `${Bytes.format(rx + tx)} total`,
    note: `Since start: ${Bytes.format(rx)} in, ${Bytes.format(tx)} out`,
  };
};

/** On a phone, tall enough for a finger. */
const CHART = "h-11 md:h-8 md:@xl:h-10";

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
  readonly plotted: boolean;
  readonly end: number;
  readonly live: boolean;
  readonly stamp: (at: number) => string;
}

function Chart({
  plot,
  lines,
  max,
  label,
}: {
  readonly plot: Plot;
  readonly lines: ReadonlyArray<Line>;
  readonly max: number;
  readonly label: string;
}) {
  if (!plot.plotted) return <div aria-hidden className={CHART} />;
  if (!lines.some((line) => hasPoints(line.points))) return <Quiet>No data</Quiet>;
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

function IdleUsage({
  unit,
  quiet,
  space,
  tone,
  flat = false,
}: {
  readonly unit: Unit;
  readonly quiet: ReactNode;
  readonly space: string | undefined;
  readonly tone: string | undefined;
  readonly flat?: boolean;
}) {
  const content = (
    <>
      {quiet === null ? null : (
        <span role="status" className="mr-auto w-full text-muted-foreground @xl:w-auto">
          {quiet}
        </span>
      )}
      <dl className="flex flex-1 justify-between gap-2 @xl:flex-none @xl:gap-6">
        <div>
          <dt className="text-muted-foreground">CPU limit</dt>
          <dd>{cores(unit.limits.cpuMillis / 1000)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Memory limit</dt>
          <dd>{Bytes.format(unit.limits.memoryMiB * Bytes.MiB)}</dd>
        </div>
        {space === undefined ? null : (
          <div>
            <dt className="text-muted-foreground">Disk used</dt>
            <dd className={tone}>{space}</dd>
          </div>
        )}
      </dl>
    </>
  );
  if (flat) {
    return (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-card px-4 py-3 text-xs tabular-nums">
        {content}
      </div>
    );
  }
  return (
    <Card className="flex-row flex-wrap items-center gap-x-4 gap-y-2 px-3 py-3 text-xs tabular-nums">
      {content}
    </Card>
  );
}

const diskDetails = (reading: ReturnType<typeof useDisk>, stat: Stat | undefined) => {
  if (reading === "incomplete")
    return {
      space: "Partial scan",
      tone: "text-warning-foreground",
      detail: "Disk scan incomplete. Check Volumes.",
    };
  if (reading === null || reading.volumes === 0 || stat === undefined)
    return { space: undefined, tone: undefined, detail: undefined };
  return {
    space: formatPair(stat.value, Bytes.format(reading.cap)),
    tone: usageValueTone(stat.part),
    detail: `${stat.value} ${stat.of} used`,
  };
};

function NoticeText({ notice, words }: { readonly notice: UsageNotice; readonly words: string }) {
  switch (notice.kind) {
    case "loading":
      return (
        <span className="inline-flex animate-grace-in items-center gap-1.5 opacity-0 motion-reduce:opacity-100">
          <Spinner />
          Loading metrics
        </span>
      );
    case "waiting":
      return "Waiting for live readings";
    case "stale":
      return (
        <span>
          Readings paused. Last sample at <Clock at={notice.at} precision="seconds" />.
        </span>
      );
    case "empty":
      return `No usage data for ${words}`;
  }
}

function CurrentValue({ stat }: { readonly stat: Stat | undefined }) {
  return <span className={usageValueTone(stat?.part ?? 0)}>{stat?.value ?? "–"}</span>;
}

function Cards({
  unit,
  current,
  range,
  points,
  plot,
  notice,
  flat = false,
}: {
  readonly unit: Unit;
  readonly current: ReturnType<typeof currentOf>;
  readonly range: Range;
  readonly points: MetricPoints;
  readonly plot: Plot;
  readonly notice: UsageNotice | null;
  readonly flat?: boolean;
}) {
  const cpus = unit.limits.cpuMillis / 1000;
  const memory = unit.limits.memoryMiB * Bytes.MiB;
  const reading = useDisk(unit);
  const [cpu, ram, disk] = statsOf(
    unit,
    current?.sample,
    reading === "incomplete" ? null : reading,
  );
  const live = current?.values;
  const network: ReadonlyArray<Line> = [
    { key: "rx", label: "In", tone: 3, points: points.rx, format: rate },
    { key: "tx", label: "Out", tone: 4, points: points.tx, format: rate },
  ];
  const io: ReadonlyArray<Line> = [
    { key: "read", label: "Read", tone: 5, points: points.read, format: rate },
    { key: "write", label: "Write", tone: 1, points: points.write, format: rate },
  ];
  const netMax = Math.max(10 * Bytes.KiB, useCeiling(range, plot, points.rx, points.tx));
  const ioMax = useCeiling(range, plot, points.read, points.write);
  const throughput = [live?.rx ?? null, live?.tx ?? null];
  const transfer = [live?.read ?? null, live?.write ?? null];
  const sent = sentOf(current?.sample);
  const { space, tone, detail } = diskDetails(reading, disk);
  const { plotted } = plot;
  const message = notice === null ? null : <NoticeText notice={notice} words={plot.words} />;
  if (!plotted && !isActive(unit.observedState))
    return <IdleUsage unit={unit} quiet={message} space={space} tone={tone} flat={flat} />;
  return (
    <div className="relative">
      <div
        className={
          flat
            ? "grid grid-cols-2 gap-px border-b border-border bg-border"
            : "grid grid-cols-2 gap-2 @2xl:grid-cols-4 @2xl:gap-3"
        }
      >
        <StatCard
          label="CPU"
          detail={cores(cpus)}
          flat={flat}
          chart={
            <Chart
              plot={plot}
              max={cpus}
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
          <CurrentValue stat={cpu} />
        </StatCard>
        <StatCard
          label="Memory"
          detail={Bytes.format(memory)}
          flat={flat}
          chart={
            <Chart
              plot={plot}
              max={memory}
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
          <CurrentValue stat={ram} />
        </StatCard>
        <StatCard
          label="Network"
          detail={sent.detail}
          flat={flat}
          chart={<Chart plot={plot} max={netMax} label="Network I/O" lines={network} />}
        >
          <Transfer label="Network" lines={network} values={throughput} note={sent.note} />
        </StatCard>
        <StatCard
          label="Disk I/O"
          detail={space ?? "read + write"}
          warning={tone}
          flat={flat}
          chart={<Chart plot={plot} max={ioMax} label="Disk I/O" lines={io} />}
        >
          <Transfer label="Disk" lines={io} values={transfer} note={detail} />
        </StatCard>
      </div>
      {message === null ? null : (
        <p
          role="status"
          className={cn(
            "text-xs text-muted-foreground",
            !plotted
              ? "pointer-events-none absolute inset-x-0 bottom-0 flex h-10 items-center justify-center px-2 text-center"
              : flat
                ? "border-b border-border bg-card px-4 py-2"
                : "px-1 pt-2",
          )}
        >
          <span className="rounded-md bg-card px-2 py-1">{message}</span>
        </p>
      )}
    </div>
  );
}

function Usage({
  unit,
  range,
  flat = false,
}: {
  readonly unit: Unit;
  readonly range: Range;
  readonly flat?: boolean;
}) {
  const metrics = useQuery(metricsQuery(unit.id));
  const now = useNow();
  const data = metrics.data?.metrics;
  const newest = data?.samples.at(-1);
  const active = isActive(unit.observedState);
  const latest = currentOf(data?.samples ?? [], active ? unit.runtime.runId : null);
  const fresh = useRecent(latest === undefined ? null : latest.sample.sampledAt);
  const current = fresh ? latest : undefined;
  const end = current === undefined ? now : Date.parse(current.sample.sampledAt);
  const readings = data === undefined ? [] : readingsOf(data);
  const points = pointsOf(readings, range, end, LAG_MS + 10_000);
  const { seconds, words, points: count } = RANGES[range];
  const plot: Plot = {
    seconds,
    stepMs: range === "1m" ? (newest?.intervalMs ?? 2000) : (seconds * 1000) / count,
    words,
    plotted: Object.values(points).some(hasPoints),
    end: range === "1m" ? end : alignedEnd(range, end),
    live: range === "1m" && current !== undefined,
    stamp: stampOf(range),
  };
  const notice = usageNoticeOf({
    loaded: data !== undefined,
    failed: metrics.isError,
    active,
    latest: latest?.sample.sampledAt,
    fresh,
    plotted: plot.plotted,
  });
  return (
    <section aria-label="Usage" className={cn("flex flex-col", !flat && "gap-3")}>
      <Cards
        unit={unit}
        current={current}
        range={range}
        points={points}
        plot={plot}
        notice={notice}
        flat={flat}
      />
      {metrics.isError ? (
        <div className={flat ? "border-b border-border px-4 py-2.5" : undefined}>
          <ProblemBanner
            error={metrics.error}
            title="Could not load metrics"
            onRetry={() => void metrics.refetch()}
            retrying={metrics.isFetching}
          />
        </div>
      ) : null}
    </section>
  );
}

function Activity({
  org,
  unit,
  limit,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly limit: number;
}) {
  const history = useInfiniteQuery(historyQuery(`unit:${unit.id}`));
  return (
    <Card className="min-w-0">
      <CardLinkHeader to={paths.server(org, unit.id, "history")}>Recent activity</CardLinkHeader>
      <CardBody className="px-3 py-1.5">
        <Loaded query={history}>
          {(data) => (
            <RecentActivity
              entries={summarize(data.pages.flatMap((page) => page.entries)).slice(0, limit)}
              unit={unit}
              org={org}
            />
          )}
        </Loaded>
      </CardBody>
    </Card>
  );
}

/** Use the same retained run on both layouts. It may predate the most recent exit. */
function SavedLogs({
  org,
  unit,
  runs,
  mobile,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly runs: ReadonlyArray<Schemas["UnitRun"]>;
  readonly mobile: boolean;
}) {
  // A stop event can arrive before run history records the exit.
  if (runs[0]?.exitedAt === null) return null;
  const saved = runs.find((run) => run.exitedAt !== null && run.hasLogs);
  if (!saved?.exitedAt) return null;
  return (
    <Link
      to={`${paths.server(org, unit.id, "console")}?run=${encodeURIComponent(saved.id)}`}
      className={cn(
        "flex min-h-12 items-center gap-2 text-sm font-medium focus-ring-inset hover:bg-muted/50 active:bg-accent",
        mobile ? "border-b px-4" : "rounded-xl border bg-card px-3",
      )}
    >
      <span className="mr-auto">Open saved logs</span>
      <Time
        at={saved.exitedAt}
        className="text-xs font-normal text-muted-foreground no-underline"
      />
      <ArrowUpRight aria-hidden className="size-4 text-muted-foreground" />
    </Link>
  );
}

function RunAlerts({
  org,
  unit,
  consoleAllowed,
  mobile,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly consoleAllowed: boolean;
  readonly mobile: boolean;
}) {
  const power = useCapability({ action: "power.read", targets: { unit: unit.id } });
  const history = useInfiniteQuery({
    ...unitRunsQuery(unit.id),
    enabled: power.allowed,
    retry: false,
  });
  const runs = power.allowed ? history.data?.pages[0]?.runs : undefined;
  const inactive = !isActive(unit.observedState);
  const saved =
    inactive && consoleAllowed && runs ? (
      <SavedLogs org={org} unit={unit} runs={runs} mobile={mobile} />
    ) : null;
  return (
    <>
      <SetupAlert org={org} unit={unit} />
      {runs && outOfMemory(runs) ? <MemoryAlert org={org} unit={unit} /> : null}
      <HaltedAlert unit={unit} />
      <StoppedAlert unit={unit} />
      <WaitingAlert unit={unit} />
      <RestartNotes unit={unit} />
      {saved}
    </>
  );
}

export function Overview({
  org,
  unit,
  range,
  consoleAllowed,
  consolePending = false,
  mobile = false,
  backupsShown = false,
  backupsAllowed = false,
  settingsShown = false,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly range: Range;
  readonly consoleAllowed: boolean;
  /** Whether that is still being checked: the phone's preview keeps its place meanwhile. */
  readonly consolePending?: boolean;
  readonly mobile?: boolean;
  readonly backupsShown?: boolean;
  readonly backupsAllowed?: boolean;
  readonly settingsShown?: boolean;
}) {
  const [pinned] = useConsolePin(unit);
  const alerts = (
    <RunAlerts org={org} unit={unit} consoleAllowed={consoleAllowed} mobile={mobile} />
  );
  if (mobile) {
    return (
      <div className="flex min-w-0 flex-col">
        <div className="flex flex-col empty:hidden [&>[data-slot=alert]]:rounded-none [&>[data-slot=alert]]:border-x-0 [&>[data-slot=alert]]:border-t-0 [&>[data-slot=alert]]:px-4 [&>[data-slot=alert]]:py-3">
          {alerts}
        </div>
        <Usage unit={unit} range={range} flat />
        {isActive(unit.observedState) && (consoleAllowed || consolePending) && pinned ? (
          <MobileConsolePreview key={unit.id} org={org} unit={unit} pending={consolePending} />
        ) : null}
        <MobileOverviewLinks
          org={org}
          unit={unit}
          backupsShown={backupsShown}
          backupsAllowed={backupsAllowed}
          settingsShown={settingsShown}
        />
        <ImageCard org={org} unit={unit} flat />
      </div>
    );
  }
  const preview = consoleAllowed && pinned && isRunning(unit);
  return (
    <>
      {alerts}
      <Usage unit={unit} range={range} />
      {/* The console takes the whole width, where long lines fit; the cards sit beneath it. */}
      {preview ? <ConsolePreview key={unit.id} org={org} unit={unit} /> : null}
      <div
        className={cn(
          "grid min-w-0 items-start gap-3",
          unit.config?.process != null && "@2xl:grid-cols-2",
        )}
      >
        <Activity org={org} unit={unit} limit={preview ? 3 : 5} />
        <ImageCard org={org} unit={unit} />
      </div>
    </>
  );
}
