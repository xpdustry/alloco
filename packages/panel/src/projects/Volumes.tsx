import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import {
  ALLOWED,
  type Capability,
  deniedBecause,
  useCapabilities,
  useCapability,
} from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { volumesQuery } from "../api/storage.ts";
import { allOf } from "../org/gates.ts";
import { Card } from "../ui/Card.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { mountableVolumes, mountGateOf, stuckOf, volumesGateOf } from "./mounts.ts";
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

function ProjectVolumes({ org, project }: { readonly org: string; readonly project: string }) {
  const query = useQuery(volumesQuery(project));
  const createGate = useCapability({ action: "volume.create", targets: { project } });
  const [creating, setCreating] = useState(false);
  const [resizing, setResizing] = useState<Volume | null>(null);
  const [deleting, setDeleting] = useState<Volume | null>(null);
  const action = (
    <GatedButton gate={createGate} size="toolbar" onClick={() => setCreating(true)}>
      <Icon name="plus" />
      New volume
    </GatedButton>
  );
  return (
    <Card className="@container min-w-0">
      <VolumesList
        org={org}
        query={query}
        server={undefined}
        unitUpdate={NO_UNIT_GATE}
        headerAction={action}
        onResize={setResizing}
        onDelete={setDeleting}
      />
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
  offered,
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
  /** The volumes the viewer may mount here. */
  readonly offered: ReadonlyArray<Volume>;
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
          available={offered}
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

/**
 * Mounting changes the volume too: the dialog offers the volumes the viewer may change, and a new
 * one where they may create it in the project. Whoever creates volumes there changes them all.
 */
const useMountGates = (
  server: Unit,
  mountable: ReadonlyArray<Volume>,
  createGate: Capability,
  volumes: { readonly isError: boolean; readonly data: unknown },
) => {
  const unitUpdate = useCapability({ action: "unit.update", targets: { unit: server.id } });
  const mountGate = mountGateOf(server.config, unitUpdate);
  const updates = useCapabilities(
    mountable.map((volume) => ({ action: "volume.update", targets: { volume: volume.id } })),
  );
  const offered = createGate.allowed
    ? mountable
    : mountable.filter((_, index) => updates[index]?.allowed === true);
  const attachGate = offered.length > 0 ? ALLOWED : createGate;
  const addGate = allOf([mountGate, attachGate, volumesGateOf(volumes)]);
  return { mountGate, addGate, offered, stuck: stuckOf(mountGate, addGate) };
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

/**
 * The node lists a volume to whoever holds every server that uses it, or its project: the mounts say
 * a shared one is there, so the list says why it is not.
 */
const sharedNote = (
  mounts: ReadonlyArray<Schemas["UnitMount"]>,
  listed: ReadonlyArray<Volume> | undefined,
) => {
  if (listed === undefined) return null;
  const hidden = mounts.filter((mount) => !listed.some((volume) => volume.id === mount.volumeId));
  if (hidden.length === 0) return null;
  const names = hidden.map((mount) => mount.volumeName).join(", ");
  return `${names} ${hidden.length === 1 ? "is" : "are"} also used by another server, so managing ${hidden.length === 1 ? "it" : "them"} takes the project.`;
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
  const [dialog, setDialog] = useState<MountDialogState>("closed");
  const [created, setCreated] = useState<Volume | null>(null);
  const [draft, setDraft] = useState(EMPTY_MOUNT_DRAFT);
  const [resizing, setResizing] = useState<Volume | null>(null);
  const [moving, setMoving] = useState<Moving | null>(null);
  const [changing, setChanging] = useState<Changing | null>(null);
  const allVolumes = mergeCreated(query.data?.volumes, created);
  const { mountGate, addGate, offered, stuck } = useMountGates(
    server,
    mountableVolumes(allVolumes, project, currentMounts),
    createGate,
    query,
  );
  const closeMount = () => {
    setDialog("closed");
    setCreated(null);
    setDraft(EMPTY_MOUNT_DRAFT);
  };
  const openMount = () => {
    // Pin the suggested volume once. Live project updates can reorder the options.
    const [first] = offered;
    setDraft({ ...EMPTY_MOUNT_DRAFT, volumeId: first?.id ?? "" });
    setDialog("mount");
  };
  const action = (
    <GatedButton gate={addGate} size="toolbar" onClick={openMount}>
      <Icon name="plus" />
      Mount volume
    </GatedButton>
  );
  return (
    <Card className="@container min-w-0">
      <VolumesList
        org={org}
        query={query}
        server={server}
        notice={[sharedNote(currentMounts, query.data?.volumes), stuck]
          .filter((line) => line !== null)
          .join(" ")}
        unitUpdate={mountGate}
        headerAction={action}
        onResize={setResizing}
        onToggleReadOnly={(volume, mount) =>
          setChanging({ volume, change: { kind: "readOnly", readOnly: !mount.readOnly } })
        }
        onUnmount={(volume) => setChanging({ volume, change: { kind: "unmount" } })}
        onMove={(volume, mount) => setMoving({ volume, mount })}
      />
      <ServerVolumeDialogs
        org={org}
        project={project}
        server={server}
        allVolumes={allVolumes}
        offered={offered}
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
