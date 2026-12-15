import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { dataOf, remoteOf, type QueryResult } from "../api/remote.ts";
import { useBackUpVolume, volumeUsageQuery } from "../api/storage.ts";
import { useManagedFilesSetting } from "../backups/ManagedFilesSetting.tsx";
import { PolicyPicker } from "../backups/PolicyPicker.tsx";
import { useVolumeTransfers } from "../backups/VolumeTransfers.tsx";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { allOf } from "../org/gates.ts";
import { Badge } from "../ui/Badge.tsx";
import { HeaderBar } from "../ui/Card.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { volumeRows } from "./mounts.ts";
import { VolumeMount } from "./VolumeMount.tsx";
import { VolumeUsage } from "./VolumeUsage.tsx";

type Volume = Schemas["Volume"];
type Unit = Schemas["Unit"];
type UnitMount = Schemas["UnitMount"];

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
      <Menu toolbar label={`Actions for ${volume.name}`} align="end" entries={entries} />
      {managedFiles.dialog}
      {transfers.dialog}
    </span>
  );
}

function VolumeRow({
  org,
  mounter,
  ...props
}: RowProps & {
  readonly org: string;
  readonly mounter: Schemas["VolumeMounter"] | undefined;
}) {
  const { volume, server } = props;
  const usage = useQuery(volumeUsageQuery(volume.id));
  return (
    <li className="grid grid-cols-volume-phone items-center gap-x-3 px-3 py-2 text-xs transition-colors hover:bg-accent/30 max-md:px-4 max-md:pt-0 max-md:pb-3 @2xl:min-h-14 @2xl:grid-cols-volume @2xl:py-1.5 @4xl:gap-x-5">
      <div className="flex min-h-11 min-w-0 flex-wrap items-center gap-x-4 @2xl:contents @max-2xl:any-pointer-coarse:gap-y-1">
        <div className="max-w-full min-w-0 @max-2xl:mr-auto">
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              name="disk"
              className="size-3.5 shrink-0 text-muted-foreground max-md:size-4 @2xl:hidden"
            />
            <CopyableValue
              className="max-md:min-h-10 max-md:font-semibold @max-2xl:any-pointer-coarse:min-h-11"
              what="Volume name"
              text={volume.name}
              truncate
            />
          </div>
          {volume.includeManagedFiles ? (
            <span className="block text-2xs text-warning-foreground">Managed files in backups</span>
          ) : null}
        </div>
        <div className="max-w-full min-w-0">
          <VolumeMount
            org={org}
            volume={volume}
            mount={mounter}
            showServer={server === undefined}
          />
        </div>
      </div>
      <div className="min-w-0 @max-2xl:col-span-2 @max-2xl:mt-1">
        <VolumeUsage volume={volume} query={usage} />
      </div>
      <div className="flex min-w-0 items-center gap-3 @max-2xl:col-span-2 @max-2xl:mt-3">
        <span className="shrink-0 text-muted-foreground @2xl:hidden">Backup policy</span>
        <PolicyPicker org={org} volume={volume} />
      </div>
      <div className="flex justify-end @max-2xl:col-start-2 @max-2xl:row-start-1 @max-2xl:-mr-2 @max-2xl:self-start">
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
      icon="disk"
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
  query,
  server,
  unitUpdate,
  headerAction,
  notice,
  onResize,
  onToggleReadOnly,
  onUnmount,
  onMove,
  onDelete,
}: {
  readonly org: string;
  readonly query: QueryResult<Schemas["VolumeList"]> & { readonly isFetching: boolean };
  readonly server: Unit | undefined;
  readonly unitUpdate: Capability;
  readonly headerAction: ReactNode;
  readonly notice?: string | null;
  readonly onResize: (volume: Volume) => void;
  readonly onToggleReadOnly?: (volume: Volume, mount: UnitMount) => void;
  readonly onUnmount?: (volume: Volume, mount: UnitMount) => void;
  readonly onMove?: (volume: Volume, mount: UnitMount) => void;
  readonly onDelete?: (volume: Volume) => void;
}) {
  const [search, setSearch] = useState("");
  const result = remoteOf(query, ({ volumes }) =>
    volumeRows(
      volumes,
      server === undefined ? undefined : { id: server.id, mounts: server.config?.mounts ?? [] },
      search,
    ),
  );
  const shown = dataOf(result);
  return (
    <>
      <HeaderBar className="flex-wrap">
        <h2 className="flex min-h-7 min-w-0 flex-1 items-center gap-2 text-sm font-medium">
          Volumes
          {shown !== undefined && shown.count > 0 ? (
            <Badge size="sm" className="tabular-nums" aria-live="polite">
              {shown.rows.length === shown.count
                ? shown.count
                : `${shown.rows.length} of ${shown.count}`}
            </Badge>
          ) : null}
        </h2>
        {(shown !== undefined && shown.count >= 5) || search !== "" ? (
          <QuickFilter
            label="Search volumes"
            placeholder={server === undefined ? "Name, server or path" : "Name or path"}
            className="@max-xl:order-last @max-xl:mb-1 @max-xl:basis-full @xl:w-56"
            value={search}
            onChange={setSearch}
          />
        ) : null}
        {shown?.count === 0 ? null : headerAction}
      </HeaderBar>
      {notice ? (
        <p className="border-b px-3 py-2 text-xs text-muted-foreground max-md:px-4">{notice}</p>
      ) : null}
      <Remote data={result} className="m-4" retrying={query.isFetching}>
        {({ count, rows }) =>
          count === 0 ? (
            server === undefined ? (
              <EmptyState icon="disk" title="No volumes yet" action={headerAction}>
                Create a volume to keep files across deployments.
              </EmptyState>
            ) : (
              <ServerEmpty org={org} server={server} mountButton={headerAction} />
            )
          ) : rows.length === 0 ? (
            <p role="status" className="px-3 py-6 text-center text-sm text-muted-foreground">
              No matching volumes
            </p>
          ) : (
            <>
              <div className="hidden grid-cols-volume gap-x-3 border-b px-3 py-2 text-xs text-muted-foreground @2xl:grid @4xl:gap-x-5">
                <span>Name</span>
                <span>{server === undefined ? "Mounted on" : "Mount path"}</span>
                <span>Disk usage</span>
                <span>Backup policy</span>
              </div>
              <ul className="divide-y divide-border/60" aria-label="Volumes">
                {rows.map(({ volume, mounter, mount }) => (
                  <VolumeRow
                    key={volume.id}
                    org={org}
                    volume={volume}
                    mounter={mounter}
                    server={server}
                    unitUpdate={unitUpdate}
                    mount={mount}
                    onResize={() => onResize(volume)}
                    onToggleReadOnly={() => {
                      if (mount !== undefined) onToggleReadOnly?.(volume, mount);
                    }}
                    onUnmount={() => {
                      if (mount !== undefined) onUnmount?.(volume, mount);
                    }}
                    onMove={() => {
                      if (mount !== undefined) onMove?.(volume, mount);
                    }}
                    onDelete={() => onDelete?.(volume)}
                  />
                ))}
              </ul>
            </>
          )
        }
      </Remote>
    </>
  );
}
