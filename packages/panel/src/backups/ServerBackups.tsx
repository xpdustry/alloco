import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { operationQuery } from "../api/operations.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import {
  backupArchiveHref,
  backupsQuery,
  useBackUpVolume,
  useDeleteBackup,
  useRestoreBackup,
  volumesQuery,
} from "../api/storage.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Checkbox } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Alert, AlertDescription } from "../ui/reui/alert.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { TOOLBAR_ACTION } from "../ui/toolbar.ts";
import { BackupFilter, filterBackups, type BackupSelection } from "./BackupFilter.tsx";
import { BackupTable } from "./BackupTable.tsx";
import { destinationOf } from "./Policies.tsx";

type Backup = Schemas["Backup"];
type Volume = Schemas["Volume"];

/** What a row is called in prose: exports and uploads are transfers, not backups. */
const nounOf = (backup: Pick<Backup, "kind">) =>
  backup.kind === "uploaded" ? "upload" : backup.kind === "export" ? "export" : "backup";

const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

const taken = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium" });

const takenAt = (backup: Backup) => taken.format(Date.parse(backup.createdAt));

const listed = (names: ReadonlyArray<string>) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const destinationSource = (destination: Schemas["BackupDestination"]) =>
  destination.kind === "local" ? "this node" : `S3 bucket ${destination.bucket}`;

function ArchiveDetails({ backup }: { readonly backup: Backup }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-y py-3 text-xs">
      <span className="inline-flex items-center gap-1.5">
        <Icon name="calendar" className="size-3.5 text-muted-foreground" />
        {takenAt(backup)}
      </span>
      <span className="inline-flex min-w-0 items-center gap-1.5 wrap-anywhere">
        <Icon name="disk" className="size-3.5 text-muted-foreground" />
        {destinationOf(backup.destination)}
      </span>
      {backup.sizeBytes === null ? null : <DataSize bytes={backup.sizeBytes} />}
    </div>
  );
}

function RestoreOptions({
  backup,
  volume,
  startAgain,
  pending,
  onChange,
}: {
  readonly backup: Backup;
  readonly volume: Volume | undefined;
  readonly startAgain: boolean;
  readonly pending: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const importing = backup.kind === "uploaded";
  const servers = [...new Set(volume?.mounters.map((mounter) => mounter.unitName))];
  const names = listed(servers);
  const action = importing ? "import" : "restore";
  return (
    <>
      {importing ? (
        <p>
          Alloco will extract the uploaded archive and rewrite managed files when the servers start.
        </p>
      ) : null}
      {backup.includesManagedFiles ? (
        <Alert variant="warning">
          <Icon name="alert" />
          <AlertDescription className="text-foreground">
            Restoring managed files can bring back old secret values.
          </AlertDescription>
        </Alert>
      ) : null}
      {servers.length > 0 || volume === undefined ? (
        <Checkbox
          label={
            <span className="wrap-anywhere">
              Restart {servers.length === 1 ? names : "servers"} after{" "}
              {importing ? "importing" : "restoring"}
              <span className="mt-1 block text-xs font-normal text-muted-foreground">
                {volume === undefined
                  ? `The ${action} stops all active servers using this volume.`
                  : `${names} will stop during the ${action}.`}{" "}
                {startAgain
                  ? "Only servers that were active will restart."
                  : "They will stay stopped afterwards."}
              </span>
            </span>
          }
          checked={startAgain}
          disabled={pending}
          onCheckedChange={onChange}
        />
      ) : null}
    </>
  );
}

function RestoreFooter({
  label,
  accepted,
  pending,
  onRestore,
  onClose,
}: {
  readonly label: "Restore" | "Import";
  readonly accepted: boolean;
  readonly pending: boolean;
  readonly onRestore: () => void;
  readonly onClose: () => void;
}) {
  if (accepted) return <Button onClick={onClose}>Close</Button>;
  return (
    <>
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="destructive" loading={pending} onClick={onRestore}>
        {label}
      </Button>
    </>
  );
}

const titleOf = (
  backup: Backup,
  into: string,
  state: Schemas["OperationState"] | "unsent" | undefined,
) => {
  if (backup.kind === "uploaded") {
    if (state === "unsent") return `Import into ${into}?`;
    if (state === "done") return `Imported into ${into}`;
    if (state === undefined || state === "running") return `Importing into ${into}…`;
    return `Import into ${into} did not finish`;
  }
  const what = `backup from ${takenAt(backup)}`;
  if (state === "unsent") return `Restore ${into}?`;
  if (state === "done") return `Restored ${what}`;
  if (state === undefined || state === "running") return `Restoring ${what}…`;
  return `Restore of ${what} did not finish`;
};

// A fresh volume has nothing to copy. The node only takes a safety backup for a prepared one.
const restoreNotice = (volume: Volume | undefined) => {
  if (volume === undefined)
    return "This archive replaces all files on the volume. Alloco backs up any existing data first.";
  return volume.allocation === null || volume.allocation.quota === null
    ? "Alloco will prepare this empty volume and extract the archive. There’s no existing data to back up."
    : "Alloco takes a safety backup, then replaces every file on the volume with this archive.";
};

function RestoreDialog({
  backup,
  volume,
  onClose,
}: {
  readonly backup: Backup;
  readonly volume: Volume | undefined;
  readonly onClose: () => void;
}) {
  const importing = backup.kind === "uploaded";
  const restore = useRestoreBackup(importing ? "Import started" : "Restore started");
  const [startAgain, setStartAgain] = useState(true);
  const accepted = restore.data;
  const state = useQuery({
    ...operationQuery(accepted?.operationId ?? ""),
    enabled: accepted !== undefined,
  }).data?.operation.state;
  return (
    <Dialog
      open
      onClose={onClose}
      title={titleOf(
        backup,
        volume?.name ?? backup.volume.name,
        accepted === undefined ? "unsent" : state,
      )}
      description={accepted === undefined ? restoreNotice(volume) : undefined}
      footer={
        <RestoreFooter
          label={importing ? "Import" : "Restore"}
          accepted={accepted !== undefined}
          pending={restore.isPending}
          onRestore={() => restore.mutate({ backup: backup.id, keepStopped: !startAgain })}
          onClose={onClose}
        />
      }
    >
      {accepted === undefined ? (
        <div className="flex flex-col gap-4 text-sm">
          <ArchiveDetails backup={backup} />
          <RestoreOptions
            backup={backup}
            volume={volume}
            startAgain={startAgain}
            pending={restore.isPending}
            onChange={setStartAgain}
          />
          <ProblemBanner error={restore.error} />
        </div>
      ) : (
        <OperationDetail operation={accepted.operationId} />
      )}
    </Dialog>
  );
}

const unfinishedReason = (backup: Pick<Backup, "kind" | "state">): string | null => {
  const noun = nounOf(backup);
  switch (backup.state) {
    case "done":
      return null;
    case "running":
      return backup.kind === "uploaded"
        ? "The upload is still arriving."
        : `The ${noun} is still running.`;
    case "failed":
      return `The ${noun} failed.`;
    case "deleting":
      return `The ${noun} is being deleted.`;
    case "missing":
      return `The ${noun}'s archive is missing from its destination.`;
  }
};

interface BackupAction {
  readonly allowed: boolean;
  readonly reason: string | null;
}

/** Backups with managed files may contain rendered secrets, so restore and download require an additional capability. */
const actionOn = (
  backup: Pick<Backup, "kind" | "state" | "includesManagedFiles">,
  own: Capability,
  extra: { readonly gate: Capability; readonly why: string },
): BackupAction => {
  const unfinished = unfinishedReason(backup);
  if (unfinished !== null) return { allowed: false, reason: unfinished };
  if (!own.allowed) return { allowed: false, reason: own.reason };
  if (backup.includesManagedFiles && !extra.gate.allowed) {
    return { allowed: false, reason: `This backup holds managed files: ${extra.why}` };
  }
  return { allowed: true, reason: null };
};

const useBackupActions = (project: string, backup: Backup) => {
  const restoreVolume = useCapability({
    action: "volume.restore",
    targets: { volume: backup.volume.id },
  });
  const remove = useCapability({
    action: "backup.delete",
    targets: { scope: `project:${project}`, resource: backup.id },
  });
  const downloadArchive = useCapability({
    action: "backup.download",
    targets: { scope: `project:${project}`, resource: backup.id },
  });
  const editConfig = useCapability({
    action: "config.write",
    targets: { scope: `project:${project}` },
  });
  const reveal = useCapability({
    action: "secret.reveal",
    targets: { scope: `project:${project}` },
  });
  const busy = backup.state === "running" || backup.state === "deleting";
  const removing = busy ? unfinishedReason(backup) : remove.reason;
  return {
    restore: actionOn(backup, restoreVolume, {
      gate: editConfig,
      why: "restoring it also needs permission to edit the project's configuration.",
    }),
    download: actionOn(backup, downloadArchive, {
      gate: reveal,
      why: "downloading it also needs permission to reveal the project's secrets.",
    }),
    remove: { allowed: !busy && remove.allowed, reason: removing },
  };
};

function BackupActions({
  project,
  backup,
  expired,
  onRestore,
  onDelete,
}: {
  readonly project: string;
  readonly backup: Backup;
  readonly expired: boolean;
  readonly onRestore: () => void;
  readonly onDelete: () => void;
}) {
  const { restore, remove, download } = useBackupActions(project, backup);
  // An export is a copy to download, not a restore point; an upload is what someone sent.
  const restoring: ReadonlyArray<MenuEntry> =
    backup.kind === "export"
      ? []
      : [
          {
            key: "restore",
            label: backup.kind === "uploaded" ? "Import…" : "Restore…",
            icon: "restart",
            disabled: expired || !restore.allowed,
            reason: expired ? "This upload has expired." : restore.reason,
            onSelect: onRestore,
          },
        ];
  const downloading: ReadonlyArray<MenuEntry> =
    backup.kind === "uploaded"
      ? []
      : [
          {
            key: "download",
            label: "Download archive",
            icon: "download",
            disabled: expired || !download.allowed,
            reason: expired ? "This export has expired." : download.reason,
            // Stream directly via browser navigation because archives can exceed in-memory Blob limits.
            onSelect: () => window.location.assign(backupArchiveHref(backup.id)),
          },
        ];
  return (
    <Menu
      label={`Backup actions for ${backup.volume.name} (${backup.kind}, ${takenAt(backup)})`}
      align="end"
      entries={[
        ...restoring,
        ...downloading,
        {
          key: "delete",
          label: "Delete…",
          icon: "trash",
          danger: true,
          group: "delete",
          disabled: !remove.allowed,
          reason: remove.reason,
          onSelect: onDelete,
        },
      ]}
    />
  );
}

function DeleteBackupDialog({
  backup,
  onClose,
}: {
  readonly backup: Backup;
  readonly onClose: () => void;
}) {
  const noun = nounOf(backup);
  const remove = useDeleteBackup(`${capitalized(noun)} deleted`);
  return (
    <ConfirmDialog
      title={`Delete this ${noun}?`}
      confirmLabel={`Delete ${noun}`}
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate(backup.id, { onSuccess: onClose })}
    >
      The {noun} from {takenAt(backup)} ({backup.volume.name}
      {backup.sizeBytes === null ? "" : `, ${Bytes.format(backup.sizeBytes)}`}) will be permanently
      deleted from {destinationSource(backup.destination)}.
    </ConfirmDialog>
  );
}

type Pending = { readonly kind: "restore" | "delete"; readonly backup: Backup } | null;

function NoBackups({
  org,
  unit,
  ids,
}: {
  readonly org: string;
  readonly unit: Schemas["Unit"];
  readonly ids: ReadonlySet<string> | null;
}) {
  const read = useCapability({
    action: "config.read",
    targets: { scope: `project:${unit.projectId}` },
  });
  if (ids?.size === 0) {
    return (
      <EmptyState
        icon="archive"
        title="No volumes to back up"
        action={
          read.allowed ? (
            <Button
              size="sm"
              render={<Link to={paths.server(org, unit.id, "volumes")} />}
              nativeButton={false}
            >
              <Icon name="disk" />
              Open Volumes
            </Button>
          ) : null
        }
      >
        Mount a volume to start taking backups.
      </EmptyState>
    );
  }
  return (
    <EmptyState icon="archive" title="No backups yet">
      {ids === null
        ? "This project has no backups."
        : read.allowed
          ? "Take a backup now or choose a schedule in Volumes."
          : "There are no backups for this server’s volumes."}
    </EmptyState>
  );
}

function Backups({
  org,
  unit,
  ids,
  volumes,
}: {
  readonly org: string;
  readonly unit: Schemas["Unit"];
  readonly ids: ReadonlySet<string> | null;
  readonly volumes: ReadonlyArray<Volume>;
}) {
  const project = unit.projectId;
  const backups = remoteOf(useQuery(backupsQuery(project)), ({ backups: list }) =>
    ids === null ? list : list.filter((backup) => ids.has(backup.volume.id)),
  );
  const [pending, setPending] = useState<Pending>(null);
  const [selection, setSelection] = useState<BackupSelection>("All");
  const rows = dataOf(backups) ?? [];
  const filter = filterBackups(rows, selection);
  const filtered = rows.length > 0 && filter.key !== "All";
  const close = () => setPending(null);
  return (
    <Card className="@container min-w-0">
      <div className="flex items-center gap-2 border-b px-3 py-2 max-md:px-4">
        <h2 className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-sm font-medium">
          {ids === null ? "Project backups" : "Backups"}
          {rows.length > 0 ? (
            <Badge size="sm" className="tabular-nums" aria-live="polite">
              {filter.rows.length !== rows.length
                ? `${filter.rows.length} of ${rows.length}`
                : rows.length}
            </Badge>
          ) : null}
        </h2>
        {rows.length > 0 ? <BackupFilter filter={filter} onChange={setSelection} /> : null}
        <BackUpNow project={project} volumes={volumes} />
      </div>
      {filtered ? (
        <div className="border-b px-3 py-1 max-md:px-4 @md:hidden">
          <button
            type="button"
            className="inline-flex h-6 max-w-full items-center gap-1 rounded-md bg-secondary px-2 text-xs focus-ring max-md:h-10"
            aria-label="Clear backup filter"
            onClick={() => setSelection("All")}
          >
            <span className="truncate">{filter.label}</span>
            <Icon name="close" className="size-3" />
          </button>
        </div>
      ) : null}
      <Remote data={backups} className="m-4" empty={<NoBackups org={org} unit={unit} ids={ids} />}>
        {() =>
          filter.rows.length === 0 ? (
            <div className="flex flex-wrap items-center justify-center gap-2 px-3 py-5 text-sm text-muted-foreground">
              <span role="status">No matching backups</span>
              <Button size="sm" onClick={() => setSelection("All")}>
                Show all
              </Button>
            </div>
          ) : (
            <BackupTable
              rows={filter.rows}
              actions={(backup, expired) => (
                <BackupActions
                  project={project}
                  backup={backup}
                  expired={expired}
                  onRestore={() => setPending({ kind: "restore", backup })}
                  onDelete={() => setPending({ kind: "delete", backup })}
                />
              )}
            />
          )
        }
      </Remote>
      {pending?.kind === "restore" ? (
        <RestoreDialog
          backup={pending.backup}
          volume={volumes.find((volume) => volume.id === pending.backup.volume.id)}
          onClose={close}
        />
      ) : null}
      {pending?.kind === "delete" ? (
        <DeleteBackupDialog backup={pending.backup} onClose={close} />
      ) : null}
    </Card>
  );
}

const mountedIds = (unit: Schemas["Unit"]): ReadonlySet<string> | null =>
  unit.config === null ? null : new Set(unit.config.mounts.map((mount) => mount.volumeId));

/** Backups hold a per-volume lock, so multi-volume servers prompt the user to pick one volume at a time. */
function BackUpNow({
  project,
  volumes,
}: {
  readonly project: string;
  readonly volumes: ReadonlyArray<Volume>;
}) {
  const create = useCapability({
    action: "backup.create",
    targets: { scope: `project:${project}` },
  });
  const backUp = useBackUpVolume();
  const [only] = volumes;
  if (only === undefined) return null;
  if (volumes.length === 1 || !create.allowed)
    return (
      <GatedButton
        gate={create}
        size="sm"
        className={TOOLBAR_ACTION}
        loading={backUp.isPending}
        onClick={() => backUp.mutate(only.id)}
      >
        <Icon name="archive" className="@max-sm:hidden" />
        Back up now
      </GatedButton>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button size="sm" className={TOOLBAR_ACTION} loading={backUp.isPending} />}
      >
        <Icon name="archive" className="@max-sm:hidden" />
        Back up now
        <Icon name="chevronDown" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto max-w-(--available-width) min-w-44">
        {volumes.map((volume) => (
          <DropdownMenuItem key={volume.id} onClick={() => backUp.mutate(volume.id)}>
            <span className="truncate font-mono text-xs">{volume.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ServerBackups({
  org,
  unit,
}: {
  readonly org: string;
  readonly unit: Schemas["Unit"];
}) {
  const ids = mountedIds(unit);
  const read = useCapability({
    action: "config.read",
    targets: { scope: `project:${unit.projectId}` },
  });
  const canList = ids !== null && read.allowed;
  const volumes = remoteOf(
    useQuery({ ...volumesQuery(unit.projectId), enabled: canList }),
    (data) => data.volumes.filter((volume) => ids?.has(volume.id) === true),
  );
  return (
    <>
      {canList && volumes.state === "failed" ? (
        <ProblemBanner
          title="Could not load this server's volumes"
          hint="You can still browse backups. Retry to load the volumes available for a new backup."
          error={volumes.error}
          onRetry={volumes.retry}
        />
      ) : null}
      <Backups
        key={unit.id}
        org={org}
        unit={unit}
        ids={ids}
        volumes={canList ? (dataOf(volumes) ?? []) : []}
      />
    </>
  );
}
