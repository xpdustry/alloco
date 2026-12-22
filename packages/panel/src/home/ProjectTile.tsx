import { Pin } from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { useUnitsSampleHistories } from "../api/events.ts";
import { answered, type Failure, type RemoteData } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import type { Look } from "../projects/look.ts";
import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { ProjectMenu } from "../projects/ProjectMenu.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import type { DotTone } from "../ui/StatusDot.tsx";
import { cpuFigure, cores, Total, usageValueTone } from "../ui/Usage.tsx";
import { formatMemory, formatPair, pulseOf, shareOf } from "../units/telemetry.ts";
import { isRunning, needsAttention, unitView } from "../units/UnitState.tsx";

type Unit = Schemas["Unit"];

export interface Summary {
  readonly project: Schemas["Project"];
  readonly units: ReadonlyArray<Unit>;
  readonly read: RemoteData<ReadonlyArray<Unit>>["state"];
  readonly failure: Failure | null;
  readonly running: number;
}

export const summarise = (
  project: Schemas["Project"],
  read: RemoteData<ReadonlyArray<Unit>>,
): Summary => {
  const units = answered(read) ? read.data : [];
  return {
    project,
    units,
    read: read.state,
    failure: read.state === "failed" ? { error: read.error, retry: read.retry } : null,
    running: units.filter(isRunning).length,
  };
};

export const useProjectPulse = (units: ReadonlyArray<Unit>) =>
  pulseOf(units, useUnitsSampleHistories(units.map((unit) => unit.id)));

export function Highlight({ text, needle }: { readonly text: string; readonly needle: string }) {
  const at = needle === "" ? -1 : text.toLowerCase().indexOf(needle);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-xs bg-primary/30 text-foreground">
        {text.slice(at, at + needle.length)}
      </mark>
      {text.slice(at + needle.length)}
    </>
  );
}

export const SEGMENT: Readonly<Record<DotTone, string>> = {
  ok: "bg-success-foreground/75",
  busy: "animate-busy-pulse bg-info motion-reduce:animate-none",
  idle: "bg-muted-foreground/35",
  danger: "bg-destructive",
  warn: "bg-warning",
};

function HealthBar({
  org,
  units,
  only,
}: {
  readonly org: string;
  readonly units: ReadonlyArray<Unit>;
  readonly only: ReadonlySet<string> | undefined;
}) {
  return (
    <div className="grid grid-health gap-x-0.5" role="list" aria-label="Servers">
      {units.map((unit) => {
        const view = unitView(unit);
        return (
          <span key={unit.id} role="listitem">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Link
                    to={paths.server(org, unit.id)}
                    aria-label={`${unit.name}, ${view.label}`}
                    // A busy project's segments are narrower than a finger. Each server opens
                    // from the project's list too, WCAG 2.5.8's equivalent-control exception.
                    data-touch-exempt="equivalent"
                    className="group/server relative z-10 flex h-6 items-center rounded-sm focus-ring"
                  >
                    <span
                      data-health={view.tone}
                      className={cn(
                        "h-2 w-full rounded-xs transition-transform group-hover/server:scale-y-125 motion-reduce:transition-none",
                        SEGMENT[view.tone],
                        only !== undefined && !only.has(unit.id) && "opacity-20",
                      )}
                    />
                  </Link>
                }
              />
              <TooltipContent>
                {unit.name}, {view.label.toLowerCase()}
              </TooltipContent>
            </Tooltip>
          </span>
        );
      })}
    </div>
  );
}

function TileReadings({ units }: { readonly units: ReadonlyArray<Unit> }) {
  const { cpu, memory, active, reporting } = useProjectPulse(units);
  if (active > 0 && reporting === 0) {
    return <p className="mt-2 text-xs text-muted-foreground">Waiting for metrics…</p>;
  }
  return (
    <div className="mt-auto grid grid-cols-2 gap-4 pt-1">
      <Total
        label="CPU"
        used={cpu.used}
        held={cpu.held}
        detail={`${cpuFigure(cpu.used)} / ${cores(cpu.held)}`}
      />
      <Total
        label="Memory"
        used={memory.used}
        held={memory.held}
        detail={formatPair(formatMemory(memory.used), formatMemory(memory.held))}
      />
    </div>
  );
}

function TileBody({
  org,
  summary,
  only,
}: {
  readonly org: string;
  readonly summary: Summary;
  readonly only: ReadonlySet<string> | undefined;
}) {
  if (summary.failure !== null) {
    return (
      <ProblemBanner
        title="Could not load servers"
        error={summary.failure.error}
        onRetry={summary.failure.retry}
        className="relative z-10"
      />
    );
  }
  if (summary.read === "loading") return <Spinner className="m-auto" />;
  if (summary.units.length === 0) {
    return <p className="text-xs text-muted-foreground">No servers</p>;
  }
  return (
    <>
      <HealthBar org={org} units={summary.units} only={only} />
      <TileReadings units={summary.units} />
    </>
  );
}

const PROJECT_TILE_ICON = "size-8 rounded-lg ring-1 ring-current/15 ring-inset";

const attentionTone = (units: ReadonlyArray<Unit>): "danger" | "warn" | null => {
  let warn = false;
  for (const unit of units) {
    if (!needsAttention(unit)) continue;
    if (unitView(unit).tone === "danger") return "danger";
    warn = true;
  }
  return warn ? "warn" : null;
};

function CountLabel({
  summary,
  tone,
}: {
  readonly summary: Summary;
  readonly tone: "danger" | "warn" | null;
}) {
  const { units } = summary;
  const pulse = useProjectPulse(units);
  if (pulse.reporting > 0 && pulse.reporting < pulse.active) {
    return (
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {pulse.reporting}/{pulse.active} reporting
      </span>
    );
  }
  if (units.length === 0) return null;
  return (
    <span
      className={cn(
        "shrink-0 font-mono text-xs tabular-nums",
        tone === "danger"
          ? "text-destructive-foreground"
          : tone === "warn"
            ? "text-warning-foreground"
            : "text-muted-foreground",
      )}
    >
      {summary.running}/{units.length}
    </span>
  );
}

interface ProjectTileProps {
  readonly org: string;
  readonly summary: Summary;
  readonly needle: string;
  readonly only: ReadonlySet<string> | undefined;
  readonly look: Look;
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
}

export function ProjectTile({
  org,
  summary,
  needle,
  only,
  look,
  pinned,
  onTogglePin,
}: ProjectTileProps) {
  const { project, units } = summary;
  const tone = attentionTone(units);
  return (
    <Card
      className={cn(
        "relative min-w-0 px-4 py-3.5 transition-colors",
        tone === "danger"
          ? "ring-destructive/35 hover:ring-destructive/50"
          : tone === "warn"
            ? "ring-warning/35 hover:ring-warning/50"
            : "hover:ring-foreground/20",
      )}
    >
      <div className="flex items-center gap-2.5">
        <ProjectIcon look={look} className={PROJECT_TILE_ICON} />
        <Link
          to={paths.project(org, project.id)}
          className="flex min-w-0 flex-1 text-base font-semibold tracking-heading outline-none after:absolute after:inset-0 after:z-1 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
        >
          {/* The name sits above the card-wide link so only it shows the full-name tooltip. */}
          <Tooltip>
            <TooltipTrigger render={<span className="relative z-2 min-w-0 truncate" />}>
              <Highlight text={project.name} needle={needle} />
            </TooltipTrigger>
            <TooltipContent>{project.name}</TooltipContent>
          </Tooltip>
        </Link>
        {pinned ? (
          <Pin aria-label="Pinned" role="img" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
        <CountLabel summary={summary} tone={tone} />
        <ProjectMenu
          org={org}
          project={project}
          pinned={pinned}
          onTogglePin={onTogglePin}
          align="end"
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              className="relative z-10 ends-row text-muted-foreground"
              aria-label={`Actions for ${project.name}`}
            />
          }
        />
      </div>
      <div className="flex min-h-20 flex-1 flex-col pt-1.5">
        <TileBody org={org} summary={summary} only={only} />
      </div>
    </Card>
  );
}

function RowReadings({ summary }: { readonly summary: Summary }) {
  const { units } = summary;
  const pulse = useProjectPulse(units);
  if (summary.failure !== null || summary.read === "loading" || units.length === 0)
    return <span className="col-span-2 text-muted-foreground">–</span>;
  if (pulse.active > 0 && pulse.reporting === 0)
    return <span className="col-span-2 font-sans text-muted-foreground">Waiting…</span>;
  return (
    <>
      {(
        [
          ["CPU", pulse.cpu],
          ["Memory", pulse.memory],
        ] as const
      ).map(([label, part]) => {
        const value = part.held > 0 ? shareOf(part) : null;
        return (
          <span
            key={label}
            className={value === null ? "text-muted-foreground" : usageValueTone(value)}
          >
            <span className="sr-only">{label} </span>
            {value === null ? "Off" : Math.round(value * 100) + "%"}
          </span>
        );
      })}
    </>
  );
}

/** Dense desktop project row for list view; preserves links, health bar, metrics and actions. */
export function ProjectRow({
  org,
  summary,
  needle,
  only,
  look,
  pinned,
  onTogglePin,
}: ProjectTileProps) {
  const { project, units } = summary;
  const tone = attentionTone(units);
  return (
    <div
      data-project-row=""
      className={cn(
        "flex flex-col transition-colors",
        tone === "danger"
          ? "bg-destructive/6 hover:bg-destructive/10"
          : tone === "warn"
            ? "bg-warning/5 hover:bg-warning/9"
            : "hover:bg-muted/35",
      )}
    >
      <div className="relative flex min-h-13 items-center gap-3 px-4 py-2">
        <ProjectIcon look={look} className={PROJECT_TILE_ICON} />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Tooltip>
            <TooltipTrigger
              render={
                <Link
                  to={paths.project(org, project.id)}
                  className="min-w-0 truncate text-sm font-semibold tracking-heading outline-none after:absolute after:inset-y-1 after:right-12 after:left-2 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring"
                />
              }
            >
              <Highlight text={project.name} needle={needle} />
            </TooltipTrigger>
            <TooltipContent>{project.name}</TooltipContent>
          </Tooltip>
          {pinned ? (
            <Pin
              aria-label="Pinned"
              role="img"
              className="size-3.5 shrink-0 text-muted-foreground"
            />
          ) : null}
        </div>
        <div className="relative z-10 hidden w-40 shrink-0 @xl:block @3xl:w-56">
          {summary.failure !== null ? null : summary.read === "loading" ? (
            <Spinner className="mx-auto size-4" />
          ) : units.length === 0 ? (
            <span className="text-xs text-muted-foreground">No servers</span>
          ) : (
            <HealthBar org={org} units={units} only={only} />
          )}
        </div>
        <div className="w-16 shrink-0 text-right">
          <CountLabel summary={summary} tone={tone} />
        </div>
        <div className="hidden w-32 shrink-0 grid-cols-2 gap-2 text-right font-mono text-xs tabular-nums @2xl:grid">
          <RowReadings summary={summary} />
        </div>
        <ProjectMenu
          org={org}
          project={project}
          pinned={pinned}
          onTogglePin={onTogglePin}
          align="end"
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              className="relative z-10 ends-row text-muted-foreground"
              aria-label={`Actions for ${project.name}`}
            />
          }
        />
      </div>
      {summary.failure === null ? null : (
        <div className="px-4 pb-3">
          <ProblemBanner
            title="Could not load servers"
            error={summary.failure.error}
            onRetry={summary.failure.retry}
          />
        </div>
      )}
    </div>
  );
}
