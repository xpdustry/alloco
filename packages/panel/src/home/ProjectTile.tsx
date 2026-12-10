import { Bytes } from "@alloco/contract/pure";
import { Pin } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { answered, type Failure, type RemoteData } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { IconPicker } from "../projects/IconPicker.tsx";
import type { Look } from "../projects/look.ts";
import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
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
                      "w-full rounded-xs transition outline-none hover:scale-y-125 focus-visible:ring-2 focus-visible:ring-ring",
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

function TileMenu({
  org,
  project,
  pinned,
  onTogglePin,
  onPickIcon,
}: {
  readonly org: string;
  readonly project: Schemas["Project"];
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
  readonly onPickIcon: () => void;
}) {
  const create = useCapability({ action: "unit.create", targets: { project: project.id } });
  const pin: MenuEntry = pinned
    ? { key: "pin", label: "Unpin from sidebar", icon: "pinOff", onSelect: onTogglePin }
    : { key: "pin", label: "Pin to sidebar", icon: "pin", onSelect: onTogglePin };
  const servers: MenuEntry = {
    key: "servers",
    label: "Servers",
    icon: "server",
    onSelect: () => navigate(paths.project(org, project.id)),
  };
  const add: MenuEntry = {
    key: "new",
    label: "New server",
    icon: "plus",
    onSelect: () => navigate(paths.newServer(org, project.id)),
  };
  const icon: MenuEntry = {
    key: "icon",
    label: "Change icon…",
    icon: "edit",
    onSelect: onPickIcon,
  };
  return (
    <Menu
      label={`Actions for ${project.name}`}
      align="end"
      className="relative z-10 text-muted-foreground"
      entries={create.allowed ? [pin, servers, add, icon] : [pin, servers, icon]}
    />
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
  const [picking, setPicking] = useState(false);
  return (
    <Card>
      <div className="relative flex min-h-14 items-center gap-2.5 border-b py-2 pr-1.5 pl-3 transition-colors hover:bg-muted/50 has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-ring has-[a:focus-visible]:ring-inset">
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
        <TileMenu
          org={org}
          project={project}
          pinned={pinned}
          onTogglePin={onTogglePin}
          onPickIcon={() => setPicking(true)}
        />
      </div>
      <div className="@container/tile flex flex-1 flex-col gap-2 p-3">
        <TileBody org={org} summary={summary} only={only} />
      </div>
      {picking ? (
        <IconPicker
          project={project.id}
          name={project.name}
          look={look}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </Card>
  );
}
