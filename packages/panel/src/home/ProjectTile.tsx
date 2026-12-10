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
import { cpuFigure, Total } from "../ui/Usage.tsx";
import { isActive, stateView } from "../units/UnitState.tsx";

type Unit = Schemas["Unit"];
type Sample = Schemas["MetricSample"];

export interface Summary {
  readonly project: Schemas["Project"];
  readonly units: ReadonlyArray<Unit>;
  readonly read: RemoteData<ReadonlyArray<Unit>>["state"];
  readonly failure: Failure | null;
  readonly running: number;
  readonly cpu: { readonly used: number; readonly held: number };
  readonly mem: { readonly used: number; readonly held: number };
}

/** Ignores metric samples from previous runs. */
const sampleOf = (unit: Unit, samples: ReadonlyMap<string, Sample>) => {
  const sample = samples.get(unit.id);
  return sample !== undefined && isActive(unit.observedState) && sample.runId === unit.runtime.runId
    ? sample
    : undefined;
};

export const summarise = (
  project: Schemas["Project"],
  read: RemoteData<ReadonlyArray<Unit>>,
  samples: ReadonlyMap<string, Sample>,
): Summary => {
  const units = answered(read) ? read.data : [];
  const on = units.filter((unit) => isActive(unit.observedState));
  const sum = (pick: (unit: Unit) => number) => on.reduce((total, unit) => total + pick(unit), 0);
  return {
    project,
    units,
    read: read.state,
    failure: read.state === "failed" ? { error: read.error, retry: read.retry } : null,
    running: units.filter((unit) => unit.observedState === "running").length,
    cpu: {
      used: sum((unit) => sampleOf(unit, samples)?.cpuCores ?? 0),
      held: sum((unit) => unit.limits.cpuMillis / 1000),
    },
    mem: {
      used: sum((unit) => sampleOf(unit, samples)?.memoryBytes ?? 0),
      held: sum((unit) => unit.limits.memoryMiB * Bytes.MiB),
    },
  };
};

function Highlight({ text, needle }: { readonly text: string; readonly needle: string }) {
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

const SEGMENT: Readonly<Record<DotTone, string>> = {
  ok: "bg-success",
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
    <div
      className="flex h-3 gap-0.5 [&>span:first-child>a]:rounded-l-md [&>span:last-child>a]:rounded-r-md"
      role="list"
      aria-label="Servers"
    >
      {units.map((unit) => {
        const view = stateView(unit.observedState);
        return (
          <span key={unit.id} role="listitem" className="flex min-w-2 flex-1">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Link
                    to={paths.server(org, unit.id)}
                    aria-label={`${unit.name}, ${view.label}`}
                    className={cn(
                      "w-full rounded-xs focus-ring transition hover:scale-y-125",
                      SEGMENT[view.tone],
                      only !== undefined && !only.has(unit.id) && "opacity-20",
                    )}
                  />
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
      <div className="mt-auto grid gap-x-3 gap-y-2 pt-2 @[19rem]/tile:grid-cols-2">
        <Total label="CPU" used={summary.cpu.used} held={summary.cpu.held} format={cpuFigure} />
        <Total label="MEM" used={summary.mem.used} held={summary.mem.held} format={Bytes.format} />
      </div>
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
    <Card>
      <div className="relative flex min-h-14 items-center gap-2.5 border-b py-2 pr-2.5 pl-3 transition-colors hover:bg-muted/50 has-[a:focus-visible]:ring-3 has-[a:focus-visible]:ring-ring/35 has-[a:focus-visible]:ring-inset">
        <ProjectIcon look={look} />
        <Tooltip>
          <TooltipTrigger
            render={
              <Link
                to={paths.project(org, project.id)}
                className="min-w-0 flex-1 truncate text-sm font-medium outline-none after:absolute after:inset-0"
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
        {units.length > 0 ? (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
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
      <div className="@container/tile flex flex-1 flex-col gap-2 p-3">
        <TileBody org={org} summary={summary} only={only} />
      </div>
    </Card>
  );
}
