import { Bytes } from "@alloco/contract/pure";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { useHoldsOnNode } from "../navigation/me.ts";
import { paths } from "../navigation/router.ts";
import { allOf } from "../org/gates.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { CopyValue } from "../ui/CopyValue.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { FieldRow, WideRow } from "../ui/FieldRow.tsx";
import { Group } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Time } from "../ui/Time.tsx";
import { cores } from "../ui/Usage.tsx";
import { LimitsDialog, ProcessDialog } from "./ChangeDialogs.tsx";
import { shortDigest } from "./ImageCard.tsx";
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
    <Group icon="pulse" title="Runtime">
      <FieldRow
        label="Desired state"
        value={unit.wantedState === "running" ? "Running" : "Stopped"}
      />
      <FieldRow
        label="Last seen"
        value={unit.runtime.observedAt === null ? "Never" : <Time at={unit.runtime.observedAt} />}
      />
      <FieldRow label="Created" value={<Time at={unit.createdAt} />} />
      <FieldRow
        label="Server ID"
        value={<CopyValue text={unit.id} what="Server ID" long="unfold" />}
      />
      <FieldRow
        label="Run ID"
        value={
          unit.runtime.runId === null ? (
            <Default>None</Default>
          ) : (
            <CopyValue text={unit.runtime.runId} what="Run ID" long="unfold" />
          )
        }
      />
    </Group>
  );
}

function Resources({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const write = useCapability({ action: "unit.resize", targets: { unit: unit.id } });
  const [editing, setEditing] = useState(false);
  return (
    <Group
      icon="cpu"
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
    </Group>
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
  return (
    <CopyValue
      what={label}
      text={args.join("\n")}
      shown={args.map(shownArg).join(" ")}
      long="unfold"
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
          <CopyValue what="Console line" text={check.doneLine} long="unfold" />
        </span>
      );
    case "tcp":
      return <span className="text-sm">TCP port {check.port}</span>;
    case "http":
      return (
        <span className={PARTS}>
          <span>HTTP port {check.port}</span>
          <CopyValue what="Readiness path" text={check.path} long="unfold" />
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
        <CopyValue text={process.image} what="Image" long="unfold" />
      </FieldRow>
      <FieldRow label="Pinned digest">
        <CopyValue
          text={process.imageDigest}
          what="Image digest"
          shown={shortDigest(process.imageDigest)}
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
          <CopyValue text={process.workingDir} what="Working directory" long="unfold" />
        )}
      </FieldRow>
      <FieldRow label="User (UID:GID)">
        <CopyValue text={`${process.runsAs.uid}:${process.runsAs.gid}`} what="User" />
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
          <CopyValue text={process.capAdd.join(" ")} what="Capabilities" long="unfold" />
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
                <CopyValue text={entry.path} what="Scratch path" long="unfold" />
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
  // A recipe's process is changed in the recipe, by whoever edits recipes: then moved onto.
  const recipes = useHoldsOnNode("node.recipes");
  const write = allOf([
    useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } }),
    useCapability({ action: "unit.custom", targets: { project: unit.projectId } }),
  ]);
  return (
    <Group
      icon="terminal"
      title="Process"
      actions={
        unit.recipeId === null ? (
          <EditSetting label="Edit process" gate={write} onClick={() => setEditing(true)} />
        ) : recipes ? (
          <Button nativeButton={false} render={<Link to={paths.recipe(unit.recipeId)} />}>
            <Icon name="edit" />
            Edit recipe
          </Button>
        ) : (
          <Badge tone="outline">Managed by recipe</Badge>
        )
      }
    >
      <ProcessFields process={process} />
      {editing && unit.recipeId === null ? (
        <ProcessDialog unit={unit} process={process} onClose={() => setEditing(false)} />
      ) : null}
    </Group>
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
    <Group
      icon="disk"
      title="Mounts"
      actions={
        // Whoever reads these settings opens the Volumes tab too.
        <Button nativeButton={false} render={<Link to={paths.server(org, unit.id, "volumes")} />}>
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
            <CopyValue text={mount.target} what="Mount path" long="unfold" />
          </FieldRow>
        ))
      )}
    </Group>
  );
}

/**
 * Two columns under the server's tabs where both have room, one otherwise. What it runs with comes
 * first; what grows as it loads comes last, so nothing pushes another group down.
 */
export function SettingsTab({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const process = unit.config?.process;
  return (
    <div className="@container mx-auto flex w-full min-w-0 flex-col gap-7 phone:max-w-184">
      <div className="flex flex-col gap-3 empty:hidden">
        <RestartNotes unit={unit} />
      </div>
      <div className="grid min-w-0 items-start gap-7 desk:@4xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-7">
          <Resources org={org} unit={unit} />
          {process ? (
            <Process unit={unit} process={process} />
          ) : (
            <Group icon="terminal" title="Process">
              <WideRow className="text-sm text-muted-foreground">
                {unit.config === null
                  ? "You don’t have permission to view this server’s configuration."
                  : "No process configured"}
              </WideRow>
            </Group>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-7">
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
