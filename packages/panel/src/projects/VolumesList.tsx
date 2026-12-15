import { Collapsible } from "@base-ui/react/collapsible";
import { useQuery } from "@tanstack/react-query";
import { CalendarClock } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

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
import { copy, CopyableValue } from "../ui/CopyButton.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { followGrowth } from "../ui/followGrowth.ts";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { useDisplayed } from "../ui/useDisplayed.ts";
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
  compact,
  unitUpdate,
  onResize,
  ...props
}: RowProps & { readonly org: string; readonly compact: boolean }) {
  const { volume } = props;
  const gates = useRowGates(volume, props.server);
  const backUp = useBackUpVolume();
  const replace = allOf([unitUpdate, gates.update]);
  const managedFiles = useManagedFilesSetting(volume);
  const transfers = useVolumeTransfers(volume);
  const entries: MenuEntry[] = [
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
  if (compact) {
    entries.unshift({
      key: "copy-name",
      label: "Copy volume name",
      icon: "copy",
      onSelect: () => void copy(volume.name, "Volume name", () => undefined),
    });
  }
  return (
    <span className="flex items-center gap-1">
      <span role="status" className="sr-only">
        {backUp.isPending ? `Starting backup of ${volume.name}` : ""}
        {transfers.exporting ? `Exporting ${volume.name}` : ""}
      </span>
      <Menu
        toolbar
        className="@max-2xl:relative @max-2xl:z-2"
        label={`Actions for ${volume.name}`}
        align="end"
        entries={entries}
      />
      {managedFiles.dialog}
      {transfers.dialog}
    </span>
  );
}

function VolumeTrigger({ volume }: { readonly volume: Volume }) {
  const schedule = useId();
  const scheduled = volume.backupPolicyId !== null;
  return (
    <Collapsible.Trigger
      aria-label={`Details for ${volume.name}`}
      aria-describedby={scheduled ? schedule : undefined}
      className="group flex min-h-12 min-w-0 cursor-pointer items-center gap-2 text-left outline-none after:absolute after:inset-0 after:z-1 hover:after:bg-foreground/4 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
    >
      <Icon name="disk" className="text-muted-foreground" />
      <span className="relative z-2 truncate font-mono text-sm font-semibold">{volume.name}</span>
      {scheduled ? (
        <Tooltip content="Backups scheduled" className="relative z-2">
          <span id={schedule} role="img" aria-label="Backups scheduled">
            <CalendarClock aria-hidden className="size-4 text-brand" />
          </span>
        </Tooltip>
      ) : null}
      <Icon
        name="chevronDown"
        className="ml-auto text-muted-foreground transition-transform duration-200 group-data-[panel-open]:rotate-180 motion-reduce:transition-none"
      />
    </Collapsible.Trigger>
  );
}

function VolumeRow({
  org,
  mounter,
  compact,
  ...props
}: RowProps & {
  readonly org: string;
  readonly mounter: Schemas["VolumeMounter"] | undefined;
  readonly compact: boolean;
}) {
  const { volume, server } = props;
  const row = useRef<HTMLLIElement>(null);
  const usage = useQuery(volumeUsageQuery(volume.id));
  const mount = (
    <VolumeMount
      compact={compact}
      org={org}
      volume={volume}
      mount={mounter}
      showServer={server === undefined}
    />
  );
  const policy = (
    <div className="grid min-w-0 grid-cols-1 items-center gap-x-3 gap-y-1 @max-2xl:grid-cols-volume-detail">
      {compact ? <span className="text-sm text-muted-foreground">Backup policy</span> : null}
      <PolicyPicker org={org} volume={volume} />
      {volume.includeManagedFiles ? (
        <span className="truncate text-2xs text-warning-foreground @max-2xl:col-start-2">
          Managed files in backups
        </span>
      ) : null}
    </div>
  );
  // Keep the action dialogs mounted when a resize switches the list between layouts.
  return (
    <Collapsible.Root
      render={<li ref={row} />}
      className="grid min-w-0 grid-cols-volume-phone items-center gap-x-3 px-3 pt-1 pb-3 text-xs max-md:px-4 @max-2xl:relative @max-2xl:isolate @max-2xl:select-none @2xl:min-h-14 @2xl:grid-cols-volume @2xl:py-1.5 @2xl:transition-colors @2xl:hover:bg-accent/30 @4xl:gap-x-5"
      onOpenChange={(open) => {
        if (open && row.current) followGrowth(row.current);
      }}
    >
      {compact ? (
        <VolumeTrigger volume={volume} />
      ) : (
        <CopyableValue what="Volume name" text={volume.name} truncate />
      )}
      {/* The trigger spans the compact row. Only independent controls sit above it. */}
      <div className="min-w-0 @max-2xl:col-span-2 @max-2xl:grid @max-2xl:min-h-11 @max-2xl:items-center @2xl:col-start-3 @2xl:row-start-1 @max-2xl:[&_.cursor-help]:no-underline @max-2xl:[&_button]:relative @max-2xl:[&_button]:z-2">
        <VolumeUsage volume={volume} query={usage} />
      </div>
      {compact ? (
        <Collapsible.Panel className="pointer-events-none z-2 col-span-2 -mx-3 collapsible-panel min-w-0 [&_[data-slot=tooltip-trigger]]:pointer-events-auto [&_button]:pointer-events-auto">
          <div className="grid gap-2 px-3 pt-2 pb-1">
            <div className="-mx-2 min-w-0">{mount}</div>
            {policy}
          </div>
        </Collapsible.Panel>
      ) : (
        <>
          <div className="min-w-0">{mount}</div>
          {policy}
        </>
      )}
      <div className="flex justify-end @max-2xl:col-start-2 @max-2xl:row-start-1 @max-2xl:-mr-2">
        <VolumeActions org={org} compact={compact} {...props} />
      </div>
    </Collapsible.Root>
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
  const columns = useDisplayed();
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
              <div
                ref={columns.ref}
                className="hidden grid-cols-volume gap-x-3 border-b px-3 py-2 text-xs text-muted-foreground @2xl:grid @4xl:gap-x-5"
              >
                <span>Name</span>
                <span>{server === undefined ? "Mounted on" : "Mount path"}</span>
                <span>Disk usage</span>
                <span>Backup policy</span>
              </div>
              {/* Names the list's width, so a reading inside its own container can still follow the row. */}
              <ul className="@container/volumes divide-y divide-border/60" aria-label="Volumes">
                {rows.map(({ volume, mounter, mount }) => (
                  <VolumeRow
                    compact={!columns.displayed}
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
