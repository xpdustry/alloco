import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { type Capability, deniedBecause, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { volumesQuery } from "../api/storage.ts";
import { allOf } from "../org/gates.ts";
import { Card, CardHeader } from "../ui/Card.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import {
  filterForServer,
  mountableVolumes,
  mountGateOf,
  stuckOf,
  volumesGateOf,
} from "./mounts.ts";
import { firstVolumeName } from "./newServerDraft.ts";
import {
  DeleteVolume,
  EMPTY_MOUNT_DRAFT,
  MountChangeDialog,
  MountVolumeDialog,
  MoveMountDialog,
  NewVolume,
  ResizeVolume,
  type MountChange,
  type MountDraft,
} from "./VolumeDialogs.tsx";
import { VolumesList } from "./VolumesList.tsx";

type Volume = Schemas["Volume"];
type Unit = Schemas["Unit"];

const NO_UNIT_GATE: Capability = deniedBecause("Open a server to change its mounts.");
const NO_MOUNTS: ReadonlyMap<string, Schemas["UnitMount"]> = new Map();

function ProjectVolumes({ org, project }: { readonly org: string; readonly project: string }) {
  const query = useQuery(volumesQuery(project));
  const createGate = useCapability({ action: "volume.create", targets: { project } });
  const [creating, setCreating] = useState(false);
  const [resizing, setResizing] = useState<Volume | null>(null);
  const [deleting, setDeleting] = useState<Volume | null>(null);
  const action = (
    <GatedButton gate={createGate} size="sm" onClick={() => setCreating(true)}>
      <Icon name="plus" />
      New volume
    </GatedButton>
  );
  return (
    <Card>
      <CardHeader
        title="Volumes"
        count={query.data?.volumes.length}
        actions={query.data?.volumes.length === 0 ? undefined : action}
      />
      <Loaded query={query} className="m-4">
        {({ volumes: list }) => (
          <VolumesList
            org={org}
            list={list}
            server={undefined}
            unitUpdate={NO_UNIT_GATE}
            mounts={NO_MOUNTS}
            headerAction={action}
            onResize={setResizing}
            onDelete={setDeleting}
          />
        )}
      </Loaded>
      {creating ? (
        <NewVolume org={org} project={project} onClose={() => setCreating(false)} />
      ) : null}
      {resizing === null ? null : (
        <ResizeVolume org={org} volume={resizing} onClose={() => setResizing(null)} />
      )}
      {deleting === null ? null : (
        <DeleteVolume volume={deleting} onClose={() => setDeleting(null)} />
      )}
    </Card>
  );
}

type MountDialogState = "closed" | "mount" | "create";

function ServerVolumeDialogs({
  org,
  project,
  server,
  allVolumes,
  currentMounts,
  dialog,
  draft,
  onDraft,
  canCreateVolume,
  resizing,
  onStartCreate,
  onCreated,
  onBackToMount,
  onCloseMount,
  onCloseResize,
}: {
  readonly org: string;
  readonly project: string;
  readonly server: Unit;
  readonly allVolumes: ReadonlyArray<Volume>;
  readonly currentMounts: ReadonlyArray<Schemas["UnitMount"]>;
  readonly dialog: MountDialogState;
  readonly draft: MountDraft;
  readonly onDraft: (draft: MountDraft) => void;
  readonly canCreateVolume: boolean;
  readonly resizing: Volume | null;
  readonly onStartCreate: () => void;
  readonly onCreated: (volume: Volume) => void;
  readonly onBackToMount: () => void;
  readonly onCloseMount: () => void;
  readonly onCloseResize: () => void;
}) {
  return (
    <>
      {dialog === "mount" ? (
        <MountVolumeDialog
          org={org}
          server={server}
          available={mountableVolumes(allVolumes, project, currentMounts)}
          totalVolumes={allVolumes.length}
          draft={draft}
          onDraft={onDraft}
          onCreateVolume={canCreateVolume ? onStartCreate : undefined}
          onClose={onCloseMount}
        />
      ) : null}
      {dialog === "create" ? (
        <NewVolume
          org={org}
          project={project}
          defaultName={firstVolumeName(
            server.name,
            allVolumes.map((volume) => volume.name),
          )}
          onCreated={onCreated}
          onClose={onBackToMount}
        />
      ) : null}
      {resizing === null ? null : (
        <ResizeVolume org={org} volume={resizing} onClose={onCloseResize} />
      )}
    </>
  );
}

const useMountGates = (
  server: Unit,
  project: string,
  volumes: { readonly isError: boolean; readonly data: unknown },
) => {
  const unitUpdate = useCapability({ action: "unit.update", targets: { unit: server.id } });
  const mountGate = mountGateOf(server.config, unitUpdate);
  // Attaching also mutates the volume, requiring volume.update (Configuration write on the project).
  const projectWrite = useCapability({
    action: "config.write",
    targets: { scope: `project:${project}` },
  });
  const addGate = allOf([mountGate, projectWrite, volumesGateOf(volumes)]);
  return { mountGate, addGate, stuck: stuckOf(mountGate, addGate) };
};

interface Moving {
  readonly volume: Volume;
  readonly mount: Schemas["UnitMount"];
}

interface Changing {
  readonly volume: Volume;
  readonly change: MountChange;
}

const mergeCreated = (
  fetched: ReadonlyArray<Volume> | undefined,
  created: Volume | null,
): ReadonlyArray<Volume> => {
  const list = fetched ?? [];
  if (created === null || list.some((volume) => volume.id === created.id)) return list;
  return [...list, created];
};

function ServerVolumes({
  org,
  project,
  server,
}: {
  readonly org: string;
  readonly project: string;
  readonly server: Unit;
}) {
  const query = useQuery(volumesQuery(project));
  const createGate = useCapability({ action: "volume.create", targets: { project } });
  const currentMounts = server.config?.mounts ?? [];
  const rows = new Map(currentMounts.map((mount) => [mount.volumeId, mount]));
  const filtered = { ...query, data: filterForServer(query.data, server.id) };
  const { mountGate, addGate, stuck } = useMountGates(server, project, query);
  const [dialog, setDialog] = useState<MountDialogState>("closed");
  const [created, setCreated] = useState<Volume | null>(null);
  const [draft, setDraft] = useState(EMPTY_MOUNT_DRAFT);
  const [resizing, setResizing] = useState<Volume | null>(null);
  const [moving, setMoving] = useState<Moving | null>(null);
  const [changing, setChanging] = useState<Changing | null>(null);
  const allVolumes = mergeCreated(query.data?.volumes, created);
  const closeMount = () => {
    setDialog("closed");
    setCreated(null);
    setDraft(EMPTY_MOUNT_DRAFT);
  };
  const action = (
    <GatedButton gate={addGate} size="sm" onClick={() => setDialog("mount")}>
      <Icon name="plus" />
      Mount volume
    </GatedButton>
  );
  return (
    <Card>
      <CardHeader
        title="Volumes"
        count={filtered.data?.volumes.length}
        description={stuck}
        actions={filtered.data?.volumes.length === 0 ? undefined : action}
      />
      <Loaded query={filtered} className="m-4">
        {({ volumes: list }) => (
          <VolumesList
            org={org}
            list={list}
            server={server}
            unitUpdate={mountGate}
            mounts={rows}
            headerAction={action}
            onResize={setResizing}
            onToggleReadOnly={(volume, mount) =>
              setChanging({ volume, change: { kind: "readOnly", readOnly: !mount.readOnly } })
            }
            onUnmount={(volume) => setChanging({ volume, change: { kind: "unmount" } })}
            onMove={(volume, mount) => setMoving({ volume, mount })}
          />
        )}
      </Loaded>
      <ServerVolumeDialogs
        org={org}
        project={project}
        server={server}
        allVolumes={allVolumes}
        currentMounts={currentMounts}
        dialog={dialog}
        draft={draft}
        onDraft={setDraft}
        canCreateVolume={createGate.allowed}
        resizing={resizing}
        onStartCreate={() => setDialog("create")}
        onCreated={(volume) => {
          setCreated(volume);
          setDraft((current) => ({ ...current, volumeId: volume.id }));
        }}
        onBackToMount={() => setDialog("mount")}
        onCloseMount={closeMount}
        onCloseResize={() => setResizing(null)}
      />
      {moving === null ? null : (
        <MoveMountDialog
          server={server}
          volume={moving.volume}
          mount={moving.mount}
          onClose={() => setMoving(null)}
        />
      )}
      {changing === null ? null : (
        <MountChangeDialog
          server={server}
          volume={changing.volume}
          change={changing.change}
          onClose={() => setChanging(null)}
        />
      )}
    </Card>
  );
}

export function Volumes({
  org,
  project,
  server,
}: {
  readonly org: string;
  readonly project: string;
  readonly server?: Unit;
}) {
  return server === undefined ? (
    <ProjectVolumes org={org} project={project} />
  ) : (
    <ServerVolumes org={org} project={project} server={server} />
  );
}
