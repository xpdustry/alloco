import { Bytes } from "@alloco/contract/pure";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { allOf } from "../org/gates.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { CopyableId, CopyableValue } from "../ui/CopyButton.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { FieldRow, WideRow } from "../ui/FieldRow.tsx";
import { Icon } from "../ui/Icons.tsx";
import { SettingsGroup } from "../ui/SettingsGroup.tsx";
import { Time } from "../ui/Time.tsx";
import { cores } from "../ui/Usage.tsx";
import { LimitsDialog, ProcessDialog } from "./ChangeDialogs.tsx";
import { Maintenance } from "./Maintenance.tsx";
import { RestartNotes } from "./RestartNeeded.tsx";
import { EditSetting } from "./Setting.tsx";
import { StartOrderCard } from "./StartOrderCard.tsx";

type Unit = Schemas["Unit"];

function Default({ children }: { readonly children: string }) {
  return <span className="text-sm text-muted-foreground">{children}</span>;
}

function Runtime({ unit }: { readonly unit: Unit }) {
  return (
    <SettingsGroup title="Runtime">
      <FieldRow
        label="Desired state"
        value={unit.wantedState === "running" ? "Running" : "Stopped"}
      />
      <FieldRow
        label="Last seen"
        value={unit.runtime.observedAt === null ? "Never" : <Time at={unit.runtime.observedAt} />}
      />
      <FieldRow label="Created" value={<Time at={unit.createdAt} />} />
      <FieldRow label="Server ID" value={<CopyableId id={unit.id} what="Server ID" />} />
      <FieldRow
        label="Run ID"
        value={
          unit.runtime.runId === null ? (
            <Default>None</Default>
          ) : (
            <CopyableId id={unit.runtime.runId} what="Run ID" />
          )
        }
      />
    </SettingsGroup>
  );
}

function Resources({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const write = useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } });
  const [editing, setEditing] = useState(false);
  return (
    <SettingsGroup
      title="Resources"
      actions={<EditSetting label="Edit resources" gate={write} onClick={() => setEditing(true)} />}
    >
      <FieldRow label="CPU" value={cores(unit.limits.cpuMillis / 1000)} />
      <FieldRow label="Memory" value={<DataSize bytes={unit.limits.memoryMiB * Bytes.MiB} />} />
      <FieldRow
        label="Processes"
        value={<span className="tabular-nums">{unit.limits.pidsLimit}</span>}
      />
      {editing ? <LimitsDialog org={org} unit={unit} onClose={() => setEditing(false)} /> : null}
    </SettingsGroup>
  );
}

const shownArg = (arg: string) => (arg === "" || /[\s"\\]/u.test(arg) ? JSON.stringify(arg) : arg);

function Arguments({
  label,
  args,
}: {
  readonly label: string;
  readonly args: ReadonlyArray<string> | null;
}) {
  if (args === null) return <Default>Image default</Default>;
  if (args.length === 0) return <Default>None</Default>;
  const shown = args.map(shownArg);
  return (
    <CopyableValue
      what={label}
      text={args.join("\n")}
      line={shown.join(" ")}
      hint={<span className="font-mono whitespace-pre-line">{shown.join("\n")}</span>}
      truncate
    />
  );
}

/** A value of several parts keeps to the left once they wrap. */
const PARTS = "flex min-w-0 flex-wrap items-center gap-x-2 text-sm";

function Readiness({ check }: { readonly check: Schemas["UnitReadiness"] }) {
  switch (check.type) {
    case "running":
      return <span className="text-sm">Container running</span>;
    case "docker":
      return <span className="text-sm">Docker health check</span>;
    case "console":
      return (
        <span className={PARTS}>
          <span>Console</span>
          <CopyableValue what="Console line" text={check.doneLine} truncate />
        </span>
      );
    case "tcp":
      return <span className="text-sm">TCP port {check.port}</span>;
    case "http":
      return (
        <span className={PARTS}>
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
    <>
      <FieldRow label="Image">
        <CopyableValue text={process.image} what="Image" truncate />
      </FieldRow>
      <FieldRow label="Pinned digest">
        <CopyableValue
          text={process.imageDigest}
          what="Image digest"
          line={process.imageDigest.slice(process.imageDigest.lastIndexOf("@") + 1)}
          truncate
        />
      </FieldRow>
      <FieldRow label="Command">
        <Arguments label="Command" args={process.cmd} />
      </FieldRow>
      <FieldRow label="Entrypoint">
        <Arguments label="Entrypoint" args={process.entrypoint} />
      </FieldRow>
      <FieldRow label="Workdir">
        {process.workingDir === null ? (
          <Default>Image default</Default>
        ) : (
          <CopyableValue text={process.workingDir} what="Working directory" truncate />
        )}
      </FieldRow>
      <FieldRow label="User (UID:GID)">
        <CopyableValue text={`${process.runsAs.uid}:${process.runsAs.gid}`} what="User" />
      </FieldRow>
      <FieldRow
        label="Shared memory"
        value={
          process.shmSizeBytes === null ? (
            <Default>Default</Default>
          ) : (
            <DataSize bytes={process.shmSizeBytes} />
          )
        }
      />
      <FieldRow label="Capabilities">
        {process.capAdd.length === 0 ? (
          <Default>None added</Default>
        ) : (
          <CopyableValue text={process.capAdd.join(" ")} what="Capabilities" />
        )}
      </FieldRow>
      <FieldRow
        label="Console input"
        value={process.console ? "Enabled" : <Default>Disabled</Default>}
      />
      <FieldRow label="Readiness">
        <Readiness check={process.readiness} />
      </FieldRow>
      {process.stopGraceSeconds === null ? null : (
        <FieldRow label="Stop timeout" value={`${process.stopGraceSeconds} s`} />
      )}
      {process.tmpfs.length > 0 ? (
        <WideRow className="gap-1">
          <span className="text-sm font-medium">Scratch paths</span>
          <ul>
            {process.tmpfs.map((entry) => (
              <li
                key={entry.path}
                className="flex min-h-8 min-w-0 items-center justify-between gap-3 text-sm pointer-coarse:min-h-11"
              >
                <CopyableValue text={entry.path} what="Scratch path" truncate />
                <DataSize bytes={entry.sizeMiB * Bytes.MiB} />
              </li>
            ))}
          </ul>
        </WideRow>
      ) : null}
    </>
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
    <SettingsGroup
      title="Process"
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
    </SettingsGroup>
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
  return (
    <SettingsGroup
      title="Mounts"
      actions={
        // Whoever reads these settings opens the Volumes tab too.
        <Button
          size="sm"
          nativeButton={false}
          render={<Link to={paths.server(org, unit.id, "volumes")} />}
        >
          <Icon name="disk" />
          Volumes
        </Button>
      }
    >
      {mounts.length === 0 ? (
        <WideRow className="text-sm text-muted-foreground">No volumes mounted</WideRow>
      ) : (
        mounts.map((mount) => (
          <FieldRow
            key={mount.volumeId}
            label={
              <>
                {mount.volumeName}
                {mount.readOnly ? (
                  <Badge tone="outline" size="sm" className="ml-2 align-middle">
                    Read-only
                  </Badge>
                ) : null}
              </>
            }
          >
            <CopyableValue text={mount.target} what="Mount path" truncate />
          </FieldRow>
        ))
      )}
    </SettingsGroup>
  );
}

/**
 * Two columns under the server's tabs where both have room, one otherwise. What it runs with comes
 * first; what grows as it loads comes last, so nothing pushes another group down.
 */
export function SettingsTab({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const process = unit.config?.process;
  return (
    <div className="@container mx-auto flex w-full min-w-0 flex-col gap-6 settings-titles phone:max-w-184">
      <div className="flex flex-col gap-3 empty:hidden phone:px-4 phone:pt-4">
        <RestartNotes unit={unit} />
      </div>
      <div className="grid min-w-0 items-start gap-6 desk:@4xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-6">
          <Resources org={org} unit={unit} />
          {process ? (
            <Process unit={unit} process={process} />
          ) : (
            <SettingsGroup title="Process">
              <WideRow className="text-sm text-muted-foreground">
                {unit.config === null
                  ? "You don’t have permission to view this server’s configuration."
                  : "No process configured"}
              </WideRow>
            </SettingsGroup>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-6">
          <Runtime unit={unit} />
          {unit.config === null ? null : (
            <Mounts org={org} unit={unit} mounts={unit.config.mounts} />
          )}
          <StartOrderCard org={org} unit={unit} />
        </div>
      </div>
      <Maintenance org={org} unit={unit} />
    </div>
  );
}
