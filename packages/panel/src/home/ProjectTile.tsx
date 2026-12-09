import { Bytes } from "@alloco/contract/pure";
import { Folder, Star } from "lucide-react";
import type { ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { answered, type Failure, type RemoteData } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { cpuFigure, Total } from "../ui/Usage.tsx";
import { AddressLine, useAddresses } from "../units/Addresses.tsx";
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

function PinButton({
  name,
  pinned,
  onToggle,
}: {
  readonly name: string;
  readonly pinned: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={pinned ? `Unpin ${name}` : `Pin ${name}`}
            aria-pressed={pinned}
            className={cn(
              "relative z-10",
              pinned ? "text-warning hover:text-warning" : "text-muted-foreground",
            )}
            onClick={onToggle}
          />
        }
      >
        <Star className={cn(pinned && "fill-current")} />
      </TooltipTrigger>
      <TooltipContent>{pinned ? "Unpin" : "Pin"}</TooltipContent>
    </Tooltip>
  );
}

const SHOWN = 4;

function ServerRow({
  org,
  unit,
  needle,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly needle: string;
}) {
  const network = useCapability({ action: "network.read", targets: { scope: `unit:${unit.id}` } });
  const address = useAddresses(unit, network.allowed).find((each) => each.kind !== "inside");
  const view = stateView(unit.observedState);
  return (
    <li className="flex min-w-0 items-center gap-x-2 text-xs">
      <StatusDot tone={view.tone} label={view.label} />
      <Tooltip>
        <TooltipTrigger
          render={
            <Link
              to={paths.server(org, unit.id)}
              className="min-w-0 flex-1 truncate font-medium hover:underline"
            />
          }
        >
          <Highlight text={unit.name} needle={needle} />
        </TooltipTrigger>
        <TooltipContent>{unit.name}</TooltipContent>
      </Tooltip>
      {address === undefined ? null : (
        <AddressLine address={address} className="max-w-3/5 shrink-0" />
      )}
    </li>
  );
}

function ServerRows({
  org,
  project,
  units,
  needle,
}: {
  readonly org: string;
  readonly project: string;
  readonly units: ReadonlyArray<Unit>;
  readonly needle: string;
}) {
  const more = units.length - SHOWN;
  return (
    <ul aria-label="Servers in this project" className="flex flex-col gap-1.5">
      {units.slice(0, SHOWN).map((unit) => (
        <ServerRow key={unit.id} org={org} unit={unit} needle={needle} />
      ))}
      {more > 0 ? (
        <li className="text-xs">
          <Link to={paths.project(org, project)} className="text-muted-foreground hover:underline">
            {more} more
          </Link>
        </li>
      ) : null}
    </ul>
  );
}

export function ProjectTile({
  org,
  summary,
  needle,
  only,
  pinned,
  onTogglePin,
}: {
  readonly org: string;
  readonly summary: Summary;
  readonly needle: string;
  readonly only: ReadonlySet<string> | undefined;
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
}) {
  const { project, units } = summary;
  let body: ReactNode = <p className="text-xs text-muted-foreground">No servers</p>;
  if (summary.failure !== null) {
    body = (
      <ProblemBanner
        title="Could not load servers"
        error={summary.failure.error}
        onRetry={summary.failure.retry}
      />
    );
  } else if (summary.read === "loading") {
    body = <Spinner className="m-auto" />;
  } else if (units.length > 0) {
    body = (
      <>
        <HealthBar org={org} units={units} only={only} />
        <ServerRows
          org={org}
          project={project.id}
          units={only === undefined ? units : units.filter((unit) => only.has(unit.id))}
          needle={needle}
        />
        <div className="mt-auto grid gap-x-3 gap-y-2 pt-2 @[19rem]/tile:grid-cols-2">
          <Total label="CPU" used={summary.cpu.used} held={summary.cpu.held} format={cpuFigure} />
          <Total
            label="MEM"
            used={summary.mem.used}
            held={summary.mem.held}
            format={Bytes.format}
          />
        </div>
      </>
    );
  }
  return (
    <Card>
      <div className="relative flex min-h-14 items-center gap-2.5 border-b py-2 pr-1.5 pl-3 transition-colors hover:bg-muted/50 has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-ring has-[a:focus-visible]:ring-inset">
        <span
          aria-hidden
          className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-4"
        >
          <Folder />
        </span>
        <Link
          to={paths.project(org, project.id)}
          className="min-w-0 flex-1 text-sm font-medium break-words outline-none after:absolute after:inset-0 md:truncate"
        >
          <Highlight text={project.name} needle={needle} />
        </Link>
        {units.length > 0 ? (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {summary.running}/{units.length}
          </span>
        ) : null}
        <PinButton name={project.name} pinned={pinned} onToggle={onTogglePin} />
      </div>
      <div className="@container/tile flex flex-1 flex-col gap-2 p-3">{body}</div>
    </Card>
  );
}
