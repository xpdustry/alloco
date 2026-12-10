import { Bytes } from "@alloco/contract/pure";
import { Activity, Gauge, HardDrive, SquareTerminal, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { pinsText } from "../cores/coreMap.ts";
import { allOf } from "../org/gates.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardBody, CardHeader, Detail } from "../ui/Card.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Time } from "../ui/Time.tsx";
import { cores } from "../ui/Usage.tsx";
import { LimitsDialog, PinCoresDialog, ProcessDialog } from "./ChangeDialogs.tsx";
import { PinnedDigest } from "./ImageCard.tsx";
import { Maintenance } from "./Maintenance.tsx";
import { RestartAlert, RestartNotes } from "./RestartNeeded.tsx";
import { StartOrderCard } from "./StartOrderCard.tsx";

type Unit = Schemas["Unit"];

function Titled({
  icon: Glyph,
  children,
}: {
  readonly icon: LucideIcon;
  readonly children: string;
}) {
  return (
    <>
      <Glyph aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      {children}
    </>
  );
}

function Runtime({ unit }: { readonly unit: Unit }) {
  return (
    <Card>
      <CardHeader title={<Titled icon={Activity}>Runtime</Titled>} />
      <CardBody>
        <dl className="grid grid-cols-2 gap-4">
          <Detail label="Desired state">
            {unit.wantedState === "running" ? "Running" : "Stopped"}
          </Detail>
          <Detail label="Last seen">
            {unit.runtime.observedAt === null ? "Never" : <Time at={unit.runtime.observedAt} />}
          </Detail>
          <Detail label="Run ID" mono>
            {unit.runtime.runId ?? "None"}
          </Detail>
          <Detail label="Created">
            <Time at={unit.createdAt} />
          </Detail>
        </dl>
      </CardBody>
    </Card>
  );
}

function Resources({
  unit,
  onEdit,
  onPin,
}: {
  readonly unit: Unit;
  readonly onEdit: () => void;
  readonly onPin: () => void;
}) {
  const write = useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } });
  return (
    <Card>
      <CardHeader
        title={<Titled icon={Gauge}>Resources</Titled>}
        actions={
          <GatedButton gate={write} size="sm" onClick={onEdit}>
            <Icon name="edit" />
            Edit
          </GatedButton>
        }
      />
      <CardBody>
        <dl className="grid grid-cols-3 gap-4">
          <Detail label="CPU">{cores(unit.limits.cpuMillis / 1000)}</Detail>
          <Detail label="Memory">{Bytes.format(unit.limits.memoryMiB * Bytes.MiB)}</Detail>
          <Detail label="Processes">{unit.limits.pidsLimit}</Detail>
        </dl>
        <div className="mt-4 flex items-end justify-between gap-3 border-t pt-4">
          <dl>
            <Detail label="Pinned cores" mono>
              {pinsText(unit.cpuPins)}
            </Detail>
          </dl>
          <GatedButton gate={write} size="sm" variant="outline" onClick={onPin}>
            <Icon name="cpu" />
            Pin cores
          </GatedButton>
        </div>
      </CardBody>
    </Card>
  );
}

const listed = (values: ReadonlyArray<string> | null) =>
  values === null ? <span className="text-muted-foreground">Image default</span> : values.join(" ");

function Process({
  unit,
  process,
  onEdit,
}: {
  readonly unit: Unit;
  readonly process: Schemas["UnitProcess"];
  readonly onEdit: () => void;
}) {
  // A server without a recipe, app or game, runs what its editor names: changing it also needs
  // `unit.custom`. A recipe's server runs its recipe's process.
  const write = allOf([
    useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } }),
    useCapability({ action: "unit.custom", targets: { project: unit.projectId } }),
  ]);
  return (
    <Card>
      <CardHeader
        title={<Titled icon={SquareTerminal}>Process</Titled>}
        description="Container image and startup configuration."
        actions={
          unit.recipeId === null ? (
            <GatedButton gate={write} size="sm" onClick={onEdit}>
              <Icon name="edit" />
              Edit
            </GatedButton>
          ) : undefined
        }
      />
      <CardBody>
        <dl className="grid gap-4 sm:grid-cols-2">
          <Detail label="Image" mono>
            {process.image}
          </Detail>
          <PinnedDigest digest={process.imageDigest} />
          <Detail label="Command" mono>
            {listed(process.cmd)}
          </Detail>
          <Detail label="Entrypoint" mono>
            {listed(process.entrypoint)}
          </Detail>
          <Detail label="User" mono>
            {process.runsAs.uid}:{process.runsAs.gid}
          </Detail>
          <Detail label="Working directory" mono>
            {process.workingDir ?? "Image default"}
          </Detail>
          <Detail label="Shared memory" mono>
            {process.shmSizeBytes === null ? (
              <span className="text-muted-foreground">Default</span>
            ) : (
              Bytes.format(process.shmSizeBytes)
            )}
          </Detail>
          <Detail label="Added capabilities" mono>
            {process.capAdd.length === 0 ? (
              <span className="text-muted-foreground">None</span>
            ) : (
              process.capAdd.join(" ")
            )}
          </Detail>
        </dl>
      </CardBody>
    </Card>
  );
}

function Mounts({ config }: { readonly config: Schemas["UnitConfig"] }) {
  return (
    <Card>
      <CardHeader title={<Titled icon={HardDrive}>Mounts</Titled>} />
      {config.mounts.length === 0 ? (
        <CardBody className="text-sm text-muted-foreground">No volumes mounted</CardBody>
      ) : (
        <ul className="divide-y divide-border/60">
          {config.mounts.map((mount) => (
            <li
              key={`${mount.volumeId}:${mount.target}`}
              className="flex items-center gap-3 px-4 py-2.5 text-sm"
            >
              <Icon name="archive" className="text-muted-foreground" />
              <span className="min-w-0 font-medium wrap-anywhere">{mount.volumeName}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                {mount.target}
              </span>
              {mount.readOnly ? <Badge tone="outline">Read-only</Badge> : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

type Editing = "limits" | "process" | "pins";

function Configuration({ unit, onEdit }: { readonly unit: Unit; readonly onEdit: () => void }) {
  if (unit.config === null) {
    return (
      <Card>
        <CardBody className="text-sm text-muted-foreground">
          You do not have permission to view this server's configuration.
        </CardBody>
      </Card>
    );
  }
  const { process } = unit.config;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {process === null ? null : <Process unit={unit} process={process} onEdit={onEdit} />}
      <Mounts config={unit.config} />
    </div>
  );
}

interface EditProps {
  readonly org: string;
  readonly unit: Unit;
  readonly onClose: () => void;
}

const EDITORS: Readonly<Record<Editing, (props: EditProps) => ReactNode>> = {
  limits: (props) => <LimitsDialog {...props} />,
  pins: ({ unit, onClose }) => <PinCoresDialog unit={unit} onClose={onClose} />,
  process: ({ unit, onClose }) => {
    const process = unit.config?.process;
    return process === undefined || process === null ? null : (
      <ProcessDialog unit={unit} process={process} onClose={onClose} />
    );
  },
};

export function SettingsTab({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const [editing, setEditing] = useState<Editing | null>(null);
  return (
    <div className="flex flex-col gap-4">
      <RestartAlert unit={unit} />
      <RestartNotes unit={unit} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Runtime unit={unit} />
        <Resources
          unit={unit}
          onEdit={() => setEditing("limits")}
          onPin={() => setEditing("pins")}
        />
      </div>
      <Configuration unit={unit} onEdit={() => setEditing("process")} />
      <StartOrderCard org={org} unit={unit} />
      <Maintenance org={org} unit={unit} />
      {editing === null ? null : EDITORS[editing]({ org, unit, onClose: () => setEditing(null) })}
    </div>
  );
}
