import { Bytes } from "@alloco/contract/pure";
import { Pin } from "lucide-react";

import type { Schemas } from "../api/client.ts";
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
import { cpuFigure, cores, Total } from "../ui/Usage.tsx";
import { formatPair, pulseOf, type ProjectPulse } from "../units/telemetry.ts";
import { isRunning, unitView } from "../units/UnitState.tsx";

type Unit = Schemas["Unit"];
type Sample = Schemas["MetricSample"];

export interface Summary {
  readonly project: Schemas["Project"];
  readonly units: ReadonlyArray<Unit>;
  readonly read: RemoteData<ReadonlyArray<Unit>>["state"];
  readonly failure: Failure | null;
  readonly running: number;
  readonly pulse: ProjectPulse;
}

export const summarise = (
  project: Schemas["Project"],
  read: RemoteData<ReadonlyArray<Unit>>,
  samples: ReadonlyMap<string, ReadonlyArray<Sample>>,
): Summary => {
  const units = answered(read) ? read.data : [];
  return {
    project,
    units,
    read: read.state,
    failure: read.state === "failed" ? { error: read.error, retry: read.retry } : null,
    running: units.filter(isRunning).length,
    pulse: pulseOf(units, samples),
  };
};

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
  busy: "animate-pulse bg-info motion-reduce:animate-none",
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
                    className="group/server flex h-6 items-center rounded-sm focus-ring"
                  >
                    <span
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

function TileBody({
  org,
  summary,
  only,
}: {
  readonly org: string;
  readonly summary: Summary;
  readonly only: ReadonlySet<string> | undefined;
}) {
  const { cpu, memory, active, reporting } = summary.pulse;
  if (summary.failure !== null) {
    return (
      <ProblemBanner
        title="Could not load servers"
        error={summary.failure.error}
        onRetry={summary.failure.retry}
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
      {active > 0 && reporting === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">Waiting for metrics…</p>
      ) : (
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
            detail={formatPair(Bytes.format(memory.used), Bytes.format(memory.held))}
          />
        </div>
      )}
    </>
  );
}

export function ProjectTile({
  org,
  summary,
  needle,
  only,
  look,
  pinned,
  onTogglePin,
}: {
  readonly org: string;
  readonly summary: Summary;
  readonly needle: string;
  readonly only: ReadonlySet<string> | undefined;
  readonly look: Look;
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
}) {
  const { project, units } = summary;
  return (
    <Card className="min-w-0 px-4 py-3.5 transition-colors hover:ring-foreground/20">
      <div className="relative flex items-center gap-2.5">
        <ProjectIcon look={look} className="size-8 rounded-lg" />
        <Tooltip>
          <TooltipTrigger
            render={
              <Link
                to={paths.project(org, project.id)}
                className="min-w-0 flex-1 truncate text-base font-semibold tracking-heading outline-none after:absolute after:inset-x-0 after:-inset-y-1.5 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring"
              />
            }
          >
            <Highlight text={project.name} needle={needle} />
          </TooltipTrigger>
          <TooltipContent>{project.name}</TooltipContent>
        </Tooltip>
        {pinned ? (
          <Pin aria-label="Pinned" role="img" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
        {summary.pulse.reporting > 0 && summary.pulse.reporting < summary.pulse.active ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            {summary.pulse.reporting}/{summary.pulse.active} reporting
          </span>
        ) : units.length > 0 ? (
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
            {summary.running}/{units.length}
          </span>
        ) : null}
        <ProjectMenu
          org={org}
          project={project}
          look={look}
          pinned={pinned}
          onTogglePin={onTogglePin}
          align="end"
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              className="relative z-10 text-muted-foreground"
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
