import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { HardDrive } from "lucide-react";
import type { ReactNode } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useBackUpVolume, volumeUsageQuery } from "../api/storage.ts";
import { useManagedFilesSetting } from "../backups/ManagedFilesSetting.tsx";
import { PolicyPicker } from "../backups/PolicyPicker.tsx";
import { useVolumeTransfers } from "../backups/VolumeTransfers.tsx";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { allOf } from "../org/gates.ts";
import { Badge } from "../ui/Badge.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { Meter } from "../ui/Meter.tsx";
import { mountedOf } from "./mounts.ts";

type Volume = Schemas["Volume"];
type Unit = Schemas["Unit"];
type UnitMount = Schemas["UnitMount"];

function VolumeUsage({ volume }: { readonly volume: Volume }) {
  const usage = useQuery(volumeUsageQuery(volume.id));
  const used = usage.data?.usage.bytesUsed;
  const unmeasured = usage.data?.usage.unmeasured !== undefined;
  return (
    <div className="flex w-32 flex-col items-end gap-1.5 md:w-40">
      <span className="text-sm tabular-nums">
        {unmeasured ? "Can't measure" : used === undefined ? "…" : Bytes.format(used)}
        <span className="text-muted-foreground"> of {Bytes.format(volume.capBytes)}</span>
      </span>
      <Meter
        value={unmeasured ? volume.capBytes : (used ?? 0)}
        max={volume.capBytes}
        label={`Disk used by ${volume.name}`}
      />
    </div>
  );
}

interface RowProps {
  readonly volume: Volume;
  readonly server: Unit | undefined;
  readonly unitUpdate: Capability;
  readonly mount: UnitMount | undefined;
  readonly onResize: () => void;
  readonly onToggleReadOnly: () => void;
  readonly onUnmount: () => void;
  readonly onMove: () => void;
  readonly onDelete: () => void;
}

const gated = (gate: Capability) => ({ disabled: !gate.allowed, reason: gate.reason });

const projectEntries = (
  volume: Volume,
  remove: Capability,
  onDelete: () => void,
): ReadonlyArray<MenuEntry> => {
  const mounted = volume.mounters.length > 0;
  return [
    {
      key: "delete",
      label: "Delete…",
      group: "danger",
      icon: "trash",
      danger: true,
      ...(mounted
        ? { disabled: true, reason: "Unmount this volume from all servers first." }
        : gated(remove)),
      onSelect: onDelete,
    },
  ];
};

type MountActions = Pick<RowProps, "onToggleReadOnly" | "onUnmount" | "onMove"> & {
  readonly onBrowse: () => void;
};

const serverEntries = (
  mount: UnitMount,
  gates: { readonly replace: Capability; readonly files: Capability },
  on: MountActions,
): ReadonlyArray<MenuEntry> => [
  {
    key: "files",
    label: "Open in Files",
    group: "mount",
    icon: "folder",
    ...gated(gates.files),
    onSelect: on.onBrowse,
  },
  {
    key: "move",
    group: "mount",
    label: "Change mount path…",
    icon: "edit",
    ...gated(gates.replace),
    onSelect: on.onMove,
  },
  {
    key: "readonly",
    group: "mount",
    label: mount.readOnly ? "Make writable…" : "Make read-only…",
    icon: "lock",
    ...gated(gates.replace),
    onSelect: on.onToggleReadOnly,
  },
  {
    key: "unmount",
    group: "danger",
    label: "Unmount…",
    icon: "trash",
    danger: true,
    ...gated(gates.replace),
    onSelect: on.onUnmount,
  },
];

const useRowGates = (volume: Volume, server: Unit | undefined) => ({
  update: useCapability({ action: "volume.update", targets: { volume: volume.id } }),
  backUp: useCapability({
    action: "backup.create",
    targets: { scope: `project:${volume.projectId}` },
  }),
  remove: useCapability(
    server === undefined ? { action: "volume.delete", targets: { volume: volume.id } } : null,
  ),
  files: useCapability(
    server === undefined ? null : { action: "files.read", targets: { unit: server.id } },
  ),
});

const backUpEntry = (gate: Capability, pending: boolean, start: () => void): MenuEntry => ({
  key: "backup",
  group: "backup",
  label: pending ? "Starting backup…" : "Back up now",
  icon: "archive",
  disabled: !gate.allowed || pending,
  reason: gate.reason,
  onSelect: () => {
    if (!pending) start();
  },
});

const browse = (org: string, server: Unit, target: string) => () =>
  navigate(`${paths.server(org, server.id, "files")}?path=${encodeURIComponent(target)}`);

const listEntries = (
  org: string,
  { volume, server, mount, ...on }: Omit<RowProps, "unitUpdate" | "onResize">,
  gates: ReturnType<typeof useRowGates> & { readonly replace: Capability },
): ReadonlyArray<MenuEntry> => {
  if (server === undefined) return projectEntries(volume, gates.remove, on.onDelete);
  if (mount === undefined) return [];
  return serverEntries(
    mount,
    { replace: gates.replace, files: gates.files },
    { ...on, onBrowse: browse(org, server, mount.target) },
  );
};

function VolumeActions({
  org,
  unitUpdate,
  onResize,
  ...props
}: RowProps & { readonly org: string }) {
  const { volume } = props;
  const gates = useRowGates(volume, props.server);
  const backUp = useBackUpVolume();
  const replace = allOf([unitUpdate, gates.update]);
  const managedFiles = useManagedFilesSetting(volume);
  const transfers = useVolumeTransfers(volume);
  const entries: ReadonlyArray<MenuEntry> = [
    backUpEntry(gates.backUp, backUp.isPending, () => backUp.mutate(volume.id)),
    ...transfers.entries,
    { ...managedFiles.entry, group: "settings" },
    {
      key: "resize",
      group: "settings",
      label: "Change disk limit…",
      icon: "edit",
      ...gated(gates.update),
      onSelect: onResize,
    },
    ...listEntries(org, props, { ...gates, replace }),
  ];
  return (
    <span className="flex items-center gap-1">
      <span role="status" className="sr-only">
        {backUp.isPending ? `Starting backup of ${volume.name}` : ""}
        {transfers.exporting ? `Exporting ${volume.name}` : ""}
      </span>
      <Menu label={`Actions for ${volume.name}`} align="end" entries={entries} />
      {managedFiles.dialog}
      {transfers.dialog}
    </span>
  );
}

function VolumeRow({ org, ...props }: RowProps & { readonly org: string }) {
  const { volume, server, mount } = props;
  return (
    <li className="grid grid-cols-volume-phone items-center gap-x-3 gap-y-2 px-4 py-2.5 md:grid-cols-volume">
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-4">
          <HardDrive aria-hidden />
        </span>
        <div className="min-w-0">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-mono text-sm tracking-tight wrap-anywhere">{volume.name}</span>
            {mount?.readOnly === true ? <Badge tone="outline">Read-only</Badge> : null}
            {volume.includeManagedFiles ? (
              <Badge tone="warning">Managed files in backups</Badge>
            ) : null}
          </span>
          <div className="font-mono text-xs wrap-anywhere text-muted-foreground">
            {mount === undefined ? mountedOf(volume, server?.id) : `Mounted at ${mount.target}`}
          </div>
        </div>
      </div>
      <div className="col-span-2 flex min-w-0 flex-wrap items-center justify-between gap-3 pl-11 md:col-span-1 md:contents">
        <div className="flex md:justify-end">
          <VolumeUsage volume={volume} />
        </div>
        <PolicyPicker org={org} volume={volume} />
      </div>
      <div className="col-start-2 row-start-1 flex justify-end md:col-start-auto md:row-start-auto">
        <VolumeActions org={org} {...props} />
      </div>
    </li>
  );
}

function ServerEmpty({
  org,
  server,
  mountButton,
}: {
  readonly org: string;
  readonly server: Unit;
  readonly mountButton: ReactNode;
}) {
  return (
    <EmptyState
      icon="archive"
      title="No volumes mounted"
      action={
        <div className="flex flex-wrap items-center justify-center gap-3">
          {mountButton}
          <Link to={paths.project(org, server.projectId, "volumes")} className="text-sm underline">
            View project volumes
          </Link>
        </div>
      }
    >
      Files outside a mounted volume are read-only, except <code className="font-mono">/tmp</code>.
    </EmptyState>
  );
}

export function VolumesList({
  org,
  list,
  server,
  unitUpdate,
  mounts,
  headerAction,
  onResize,
  onToggleReadOnly,
  onUnmount,
  onMove,
  onDelete,
}: {
  readonly org: string;
  readonly list: ReadonlyArray<Volume>;
  readonly server: Unit | undefined;
  readonly unitUpdate: Capability;
  readonly mounts: ReadonlyMap<string, UnitMount>;
  readonly headerAction: ReactNode;
  readonly onResize: (volume: Volume) => void;
  readonly onToggleReadOnly?: (volume: Volume, mount: UnitMount) => void;
  readonly onUnmount?: (volume: Volume, mount: UnitMount) => void;
  readonly onMove?: (volume: Volume, mount: UnitMount) => void;
  readonly onDelete?: (volume: Volume) => void;
}) {
  if (list.length === 0) {
    return server === undefined ? (
      <EmptyState icon="archive" title="No volumes yet" action={headerAction}>
        Volumes persist server data across container replacements.
      </EmptyState>
    ) : (
      <ServerEmpty org={org} server={server} mountButton={headerAction} />
    );
  }
  const on =
    (act: ((volume: Volume, mount: UnitMount) => void) | undefined, volume: Volume) => () => {
      const mount = mounts.get(volume.id);
      if (mount !== undefined) act?.(volume, mount);
    };
  return (
    <ul className="divide-y divide-border/60" aria-label="Volumes">
      {list.map((volume) => (
        <VolumeRow
          key={volume.id}
          org={org}
          volume={volume}
          server={server}
          unitUpdate={unitUpdate}
          mount={mounts.get(volume.id)}
          onResize={() => onResize(volume)}
          onToggleReadOnly={on(onToggleReadOnly, volume)}
          onUnmount={on(onUnmount, volume)}
          onMove={on(onMove, volume)}
          onDelete={() => onDelete?.(volume)}
        />
      ))}
    </ul>
  );
}
