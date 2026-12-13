import { Bytes } from "@alloco/contract/pure";
import { Activity, ArrowUpRight, Gauge, HardDrive, SquareTerminal } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { allOf } from "../org/gates.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card, Detail } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { Time } from "../ui/Time.tsx";
import { cores } from "../ui/Usage.tsx";
import { LimitsDialog, ProcessDialog } from "./ChangeDialogs.tsx";
import { shortDigest } from "./ImageCard.tsx";
import { Maintenance } from "./Maintenance.tsx";
import { RestartAlert, RestartNotes } from "./RestartNeeded.tsx";
import { EditSetting, Setting, SettingsCard, SettingTitle } from "./Setting.tsx";
import { StartOrderCard } from "./StartOrderCard.tsx";

type Unit = Schemas["Unit"];

function RuntimeId({ id, label }: { readonly id: string; readonly label: string }) {
  return (
    <CopyableValue
      what={label}
      text={id}
      truncate
      shown={
        <span className="flex">
          <span className="truncate">{id.slice(0, -8)}</span>
          <span className="shrink-0">{id.slice(-8)}</span>
        </span>
      }
    />
  );
}

function Runtime({ unit }: { readonly unit: Unit }) {
  return (
    <SettingsCard title="Runtime" icon={Activity}>
      <dl className="px-3 py-1 max-md:px-4">
        <Setting label="Desired state">
          {unit.wantedState === "running" ? "Running" : "Stopped"}
        </Setting>
        <Setting label="Last seen">
          {unit.runtime.observedAt === null ? "Never" : <Time at={unit.runtime.observedAt} />}
        </Setting>
        <Setting label="Created">
          <Time at={unit.createdAt} />
        </Setting>
        <Setting label="Server ID">
          <RuntimeId id={unit.id} label="Server ID" />
        </Setting>
        <Setting label="Run ID">
          {unit.runtime.runId === null ? (
            <Default>None</Default>
          ) : (
            <RuntimeId id={unit.runtime.runId} label="Run ID" />
          )}
        </Setting>
      </dl>
    </SettingsCard>
  );
}

function Resources({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const write = useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } });
  const [editing, setEditing] = useState(false);
  return (
    <Card className="grid grid-cols-label-value items-center gap-x-3 px-3 py-2 max-md:px-4 @xl:flex @xl:flex-row @xl:gap-x-5 @xl:py-3">
      <SettingTitle icon={Gauge}>Resources</SettingTitle>
      <dl className="col-span-2 row-start-2 mt-2 grid min-w-0 flex-1 grid-cols-3 gap-x-2 border-t pt-2 @xl:mt-0 @xl:divide-x @xl:border-t-0 @xl:border-l @xl:pt-0 @xl:*:pl-4">
        <Detail label="CPU">{cores(unit.limits.cpuMillis / 1000)}</Detail>
        <Detail label="Memory">
          <DataSize bytes={unit.limits.memoryMiB * Bytes.MiB} />
        </Detail>
        <Detail label="Processes">{unit.limits.pidsLimit}</Detail>
      </dl>
      <EditSetting label="Edit resources" gate={write} onClick={() => setEditing(true)} />
      {editing ? <LimitsDialog org={org} unit={unit} onClose={() => setEditing(false)} /> : null}
    </Card>
  );
}

function Default({ children }: { readonly children: string }) {
  return <span className="text-muted-foreground">{children}</span>;
}

function Arguments({
  label,
  args,
}: {
  readonly label: string;
  readonly args: ReadonlyArray<string> | null;
}) {
  if (args === null) return <Default>Image default</Default>;
  if (args.length === 0) return <Default>None</Default>;
  return (
    <CopyableValue
      what={label}
      text={args.join("\n")}
      className="@max-md/settings:w-full @max-md/settings:bg-background @max-md/settings:px-2.5 @max-md/settings:py-2 max-md:@max-md/settings:bg-muted/40 @max-md/settings:[&_svg]:absolute @max-md/settings:[&_svg]:top-0.5 @max-md/settings:[&_svg]:-right-1.5 @max-md/settings:[&_svg]:size-7 @max-md/settings:[&_svg]:p-1.5"
      shown={
        <span className="block max-h-40 overflow-y-auto leading-5 break-normal @max-md/settings:text-balance">
          {args.map((arg, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- arguments are positional and can repeat.
            <span key={index}>
              {index === 0 ? null : " "}
              <span
                className={cn(
                  "inline-block max-w-full align-top break-all",
                  arg.startsWith("-") && "@max-md/settings:text-chart-2",
                )}
              >
                {arg === "" || /[\s"\\]/u.test(arg) ? JSON.stringify(arg) : arg}
              </span>
            </span>
          ))}
        </span>
      }
    />
  );
}

function Readiness({ check }: { readonly check: Schemas["UnitReadiness"] }) {
  switch (check.type) {
    case "running":
      return "Container running";
    case "docker":
      return "Docker health check";
    case "console":
      return (
        <>
          <span className="mr-2">Console</span>
          <CopyableValue what="Console line" text={check.doneLine} truncate />
        </>
      );
    case "tcp":
      return `TCP port ${check.port}`;
    case "http":
      return (
        <span className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span>HTTP port {check.port}</span>
          <CopyableValue what="Readiness path" text={check.path} truncate />
          <span className="text-muted-foreground">
            Expect {check.expectedStatus ?? "2xx or 3xx"}
          </span>
        </span>
      );
  }
}

function ProcessFields({ process }: { readonly process: Schemas["UnitProcess"] }) {
  return (
    <dl className="divide-y divide-border/60 px-3 py-1 max-md:px-4 @sm/settings:*:py-1.5">
      <Setting label="Image">
        <CopyableValue text={process.image} what="Image" truncate />
      </Setting>
      <Setting label="Pinned digest">
        <CopyableValue
          text={process.imageDigest}
          what="Image digest"
          shown={
            <>
              <span className="@max-sm/settings:hidden">{shortDigest(process.imageDigest)}</span>
              <span className="@sm/settings:hidden">{shortDigest(process.imageDigest, 6)}</span>
            </>
          }
          truncate
        />
      </Setting>
      <Setting label="Command" wide={!!process.cmd?.length}>
        <Arguments label="Command" args={process.cmd} />
      </Setting>
      <Setting label="Entrypoint" wide={!!process.entrypoint?.length}>
        <Arguments label="Entrypoint" args={process.entrypoint} />
      </Setting>
      <Setting label="Workdir">
        {process.workingDir === null ? (
          <Default>Image default</Default>
        ) : (
          <CopyableValue text={process.workingDir} what="Working directory" truncate />
        )}
      </Setting>
      <Setting label="User (UID:GID)">
        <CopyableValue text={`${process.runsAs.uid}:${process.runsAs.gid}`} what="User" />
      </Setting>
      <Setting label="Shared memory">
        {process.shmSizeBytes === null ? (
          <Default>Default</Default>
        ) : (
          <DataSize bytes={process.shmSizeBytes} />
        )}
      </Setting>
      <Setting label="Capabilities">
        {process.capAdd.length === 0 ? (
          <Default>None added</Default>
        ) : (
          <CopyableValue text={process.capAdd.join(" ")} what="Capabilities" />
        )}
      </Setting>
      <Setting label="Console input">
        {process.console ? "Enabled" : <Default>Disabled</Default>}
      </Setting>
      <Setting label="Readiness">
        <Readiness check={process.readiness} />
      </Setting>
      {process.stopGraceSeconds === null ? null : (
        <Setting label="Stop timeout">{process.stopGraceSeconds} s</Setting>
      )}
      {process.tmpfs.length > 0 ? (
        <Setting label="Scratch paths">
          <ul className="min-w-0 flex-1">
            {process.tmpfs.map((entry) => (
              <li key={entry.path} className="flex min-w-0 items-center justify-between gap-2">
                <CopyableValue text={entry.path} what="Scratch path" truncate />
                <DataSize bytes={entry.sizeMiB * Bytes.MiB} />
              </li>
            ))}
          </ul>
        </Setting>
      ) : null}
    </dl>
  );
}

function Process({
  unit,
  process,
}: {
  readonly unit: Unit;
  readonly process: Schemas["UnitProcess"];
}) {
  const [editing, setEditing] = useState(false);
  const write = allOf([
    useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } }),
    useCapability({ action: "unit.custom", targets: { project: unit.projectId } }),
  ]);
  return (
    <SettingsCard
      title="Process"
      icon={SquareTerminal}
      actions={
        unit.recipeId === null ? (
          <EditSetting label="Edit process" gate={write} onClick={() => setEditing(true)} />
        ) : (
          <Badge tone="outline" size="sm">
            Managed by recipe
          </Badge>
        )
      }
    >
      <ProcessFields process={process} />
      {editing && unit.recipeId === null ? (
        <ProcessDialog unit={unit} process={process} onClose={() => setEditing(false)} />
      ) : null}
    </SettingsCard>
  );
}

function Mounts({
  org,
  unit,
  mounts,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly mounts: Schemas["UnitConfig"]["mounts"];
}) {
  const read = useCapability({
    action: "config.read",
    targets: { scope: `project:${unit.projectId}` },
  });
  return (
    <SettingsCard
      title="Mounts"
      icon={HardDrive}
      actions={
        read.allowed ? (
          <Link
            to={paths.server(org, unit.id, "volumes")}
            className="inline-flex min-h-7 items-center gap-1 rounded px-1 text-xs font-medium text-muted-foreground focus-ring hover:text-foreground max-md:min-h-10"
          >
            Volumes
            <ArrowUpRight aria-hidden className="size-3.5" />
          </Link>
        ) : null
      }
    >
      {mounts.length === 0 ? (
        <p className="px-3 py-3 text-xs text-muted-foreground max-md:px-4">No volumes mounted</p>
      ) : (
        <ul className="max-h-56 divide-y divide-border/60 overflow-y-auto px-3 py-1 max-md:px-4">
          {mounts.map((mount) => (
            <li key={mount.volumeId} className="flex min-w-0 items-center gap-2 py-1 text-xs">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                <span className="min-w-0 font-medium wrap-anywhere">{mount.volumeName}</span>
                <div className="flex min-w-0 text-muted-foreground">
                  <CopyableValue text={mount.target} what="Mount path" truncate />
                </div>
              </div>
              {mount.readOnly ? (
                <Badge tone="outline" size="sm" className="shrink-0">
                  Read-only
                </Badge>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </SettingsCard>
  );
}

export function SettingsTab({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const process = unit.config?.process;
  return (
    <div className="@container flex min-w-0 flex-col gap-3 max-md:gap-0">
      <RestartAlert unit={unit} />
      <RestartNotes unit={unit} />
      <Resources org={org} unit={unit} />
      <div className="grid min-w-0 items-start gap-3 max-md:gap-0 @2xl:grid-cols-2 @4xl:grid-cols-5">
        <div className="flex min-w-0 flex-col gap-3 max-md:gap-0 @4xl:col-span-3">
          {process ? (
            <Process unit={unit} process={process} />
          ) : (
            <SettingsCard icon={SquareTerminal} title="Process">
              <p className="p-3 text-xs text-muted-foreground max-md:px-4">
                {unit.config === null
                  ? "You don’t have permission to view this server’s configuration."
                  : "No process configured"}
              </p>
            </SettingsCard>
          )}
          {process ? null : <Runtime unit={unit} />}
        </div>
        <div className="flex min-w-0 flex-col gap-3 max-md:gap-0 @4xl:col-span-2">
          <StartOrderCard org={org} unit={unit} />
          {unit.config === null ? null : (
            <Mounts org={org} unit={unit} mounts={unit.config.mounts} />
          )}
          {process ? <Runtime unit={unit} /> : null}
        </div>
      </div>
      <Maintenance org={org} unit={unit} />
    </div>
  );
}
