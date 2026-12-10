import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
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
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Checkbox } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Time } from "../ui/Time.tsx";
import { destinationOf } from "./Policies.tsx";

type Backup = Schemas["Backup"];
type Volume = Schemas["Volume"];

const KINDS: Readonly<
  Record<Schemas["BackupKind"], { readonly label: string; readonly tone: BadgeTone }>
> = {
  scheduled: { label: "Scheduled", tone: "neutral" },
  manual: { label: "Manual", tone: "info" },
  safety: { label: "Safety", tone: "warning" },
};

const STATES: Readonly<
  Record<Schemas["BackupState"], { readonly label: string; readonly tone: BadgeTone }>
> = {
  running: { label: "Running", tone: "info" },
  done: { label: "Done", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  deleting: { label: "Deleting", tone: "neutral" },
  missing: { label: "Archive missing", tone: "danger" },
};

const sizeOf = (backup: Backup) =>
  backup.sizeBytes === null ? "–" : Bytes.format(backup.sizeBytes);

const taken = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });

const takenAt = (backup: Backup) => taken.format(Date.parse(backup.createdAt));

const stoppedBy = (backup: Backup, volumes: ReadonlyArray<Volume>) => {
  return [
    ...new Set(
      volumes
        .filter((volume) => volume.id === backup.volume.id)
        .flatMap((volume) => volume.mounters.map((mounter) => mounter.unitName)),
    ),
  ];
};

const listed = (names: ReadonlyArray<string>) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const destinationLocation = (destination: Schemas["BackupDestination"]) =>
  destination.kind === "local" ? "on this node" : `in S3 bucket ${destination.bucket}`;

const destinationSource = (destination: Schemas["BackupDestination"]) =>
  destination.kind === "local" ? "this node" : `S3 bucket ${destination.bucket}`;

const consequenceOf = (backup: Backup, servers: ReadonlyArray<string>, startAgain: boolean) => {
  const holds = `A safety backup of ${backup.volume.name} will be taken first, then its contents will be replaced.`;
  if (servers.length === 0) return holds;
  const after = startAgain ? "restart afterwards" : "stay stopped afterwards";
  return `${listed(servers)} will stop during the restore and ${after}. ${holds}`;
};

function RestoreFooter({
  accepted,
  pending,
  onRestore,
  onClose,
}: {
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
      <Button variant="default" loading={pending} onClick={onRestore}>
        Restore
      </Button>
    </>
  );
}

const titleOf = (backup: Backup, started: boolean) =>
  started ? `Restoring backup from ${takenAt(backup)}` : `Restore backup from ${takenAt(backup)}?`;

function RestoreDialog({
  backup,
  servers,
  onClose,
}: {
  readonly backup: Backup;
  readonly servers: ReadonlyArray<string>;
  readonly onClose: () => void;
}) {
  const restore = useRestoreBackup();
  const [startAgain, setStartAgain] = useState(true);
  const accepted = restore.data;
  return (
    <Dialog
      open
      onClose={onClose}
      title={titleOf(backup, accepted !== undefined)}
      description={consequenceOf(backup, servers, startAgain)}
      footer={
        <RestoreFooter
          accepted={accepted !== undefined}
          pending={restore.isPending}
          onRestore={() => restore.mutate({ backup: backup.id, keepStopped: !startAgain })}
          onClose={onClose}
        />
      }
    >
      {accepted === undefined ? (
        <div className="flex flex-col gap-4 text-sm">
          <p className="text-xs text-muted-foreground">
            {backup.volume.name}
            {backup.sizeBytes === null ? "" : ` (${Bytes.format(backup.sizeBytes)})`}, stored{" "}
            {destinationLocation(backup.destination)}.
          </p>
          {backup.includesManagedFiles ? (
            <p>
              This backup includes managed files that may contain secret values. Restoring it
              restores those values too.
            </p>
          ) : null}
          {servers.length === 0 ? null : (
            <Checkbox
              label={`Restart ${listed(servers)} after restoring`}
              checked={startAgain}
              onCheckedChange={(checked) => setStartAgain(checked)}
            />
          )}
          <ProblemBanner error={restore.error} />
        </div>
      ) : (
        <OperationDetail operation={accepted.operationId} />
      )}
    </Dialog>
  );
}

const unfinishedReason = (state: Schemas["BackupState"]): string | null => {
  switch (state) {
    case "done":
      return null;
    case "running":
      return "The backup is still running.";
    case "failed":
      return "The backup failed.";
    case "deleting":
      return "The backup is being deleted.";
    case "missing":
      return "The backup's archive is missing from its destination.";
  }
};

interface BackupAction {
  readonly allowed: boolean;
  readonly reason: string | null;
}

/** Backups with managed files may contain rendered secrets, so restore and download require an additional capability. */
const actionOn = (
  backup: Pick<Backup, "state" | "includesManagedFiles">,
  own: Capability,
  extra: { readonly gate: Capability; readonly why: string },
): BackupAction => {
  const unfinished = unfinishedReason(backup.state);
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
  const removing = backup.state === "running" ? "The backup is still running." : remove.reason;
  return {
    restore: actionOn(backup, restoreVolume, {
      gate: editConfig,
      why: "restoring it also needs permission to edit the project's configuration.",
    }),
    download: actionOn(backup, downloadArchive, {
      gate: reveal,
      why: "downloading it also needs permission to reveal the project's secrets.",
    }),
    remove: { allowed: backup.state !== "running" && remove.allowed, reason: removing },
  };
};

const BACKUP_SORTS = {
  Created: (backup: Backup) => Date.parse(backup.createdAt),
  Volumes: (backup: Backup) => backup.volume.name,
  Size: (backup: Backup) => backup.sizeBytes,
};

function BackupRow({
  project,
  backup,
  onRestore,
  onDelete,
}: {
  readonly project: string;
  readonly backup: Backup;
  readonly onRestore: () => void;
  readonly onDelete: () => void;
}) {
  const kind = KINDS[backup.kind];
  const state = STATES[backup.state];
  const { restore, remove, download } = useBackupActions(project, backup);
  return (
    <Tr>
      <Td className="whitespace-nowrap">
        <Time at={backup.createdAt} />
      </Td>
      <Td>
        <span className="flex gap-1.5">
          <Badge tone={kind.tone}>{kind.label}</Badge>
          <Badge tone={state.tone}>{state.label}</Badge>
          {backup.includesManagedFiles ? <Badge tone="warning">Managed files</Badge> : null}
        </span>
      </Td>
      <Td className="font-mono text-xs text-muted-foreground">{backup.volume.name}</Td>
      <Td className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        {sizeOf(backup)}
      </Td>
      <Td className="text-xs text-muted-foreground">{destinationOf(backup.destination)}</Td>
      <Td className="text-right">
        <Menu
          label="Backup actions"
          align="end"
          entries={[
            {
              key: "restore",
              label: "Restore…",
              icon: "restart",
              disabled: !restore.allowed,
              reason: restore.reason,
              onSelect: onRestore,
            },
            {
              key: "download",
              label: "Download archive",
              icon: "download",
              disabled: !download.allowed,
              reason: download.reason,
              // Stream directly via browser navigation because archives can exceed in-memory Blob limits.
              onSelect: () => window.location.assign(backupArchiveHref(backup.id)),
            },
            {
              key: "delete",
              label: "Delete…",
              icon: "trash",
              danger: true,
              disabled: !remove.allowed,
              reason: remove.reason,
              onSelect: onDelete,
            },
          ]}
        />
      </Td>
    </Tr>
  );
}

function DeleteBackupDialog({
  backup,
  onClose,
}: {
  readonly backup: Backup;
  readonly onClose: () => void;
}) {
  const remove = useDeleteBackup();
  return (
    <ConfirmDialog
      title="Delete this backup?"
      confirmLabel="Delete backup"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate(backup.id, { onSuccess: onClose })}
    >
      The backup from {takenAt(backup)} ({backup.volume.name}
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
  if (ids?.size === 0) {
    return (
      <EmptyState
        icon="archive"
        title="No volumes to back up"
        action={
          <Button
            size="sm"
            render={<Link to={paths.server(org, unit.id, "volumes")} />}
            nativeButton={false}
          >
            <Icon name="disk" />
            Open Volumes
          </Button>
        }
      >
        Backups copy a server's mounted volumes. Mount one on the Volumes tab to back it up.
      </EmptyState>
    );
  }
  return (
    <EmptyState icon="archive" title="No backups yet">
      Back up now, or pick a backup schedule for the volume on the Volumes tab.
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
  const backups = useQuery(backupsQuery(project));
  const [pending, setPending] = useState<Pending>(null);
  const close = () => setPending(null);
  return (
    <Card>
      <CardHeader
        title="Backups"
        description="Restoring replaces a volume's contents in place. A safety backup is always taken first."
        actions={<BackUpNow project={project} volumes={volumes} />}
      />
      <Loaded query={backups} className="m-4">
        {({ backups: list }) => {
          const mine = ids === null ? list : list.filter((backup) => ids.has(backup.volume.id));
          return mine.length === 0 ? (
            <NoBackups org={org} unit={unit} ids={ids} />
          ) : (
            <SortedTable
              columns={[
                "Created",
                "Type",
                "Volumes",
                "Size",
                "Destination",
                { label: "Actions", hidden: true },
              ]}
              rows={mine}
              sortBy={BACKUP_SORTS}
            >
              {(backup) => (
                <BackupRow
                  key={backup.id}
                  project={project}
                  backup={backup}
                  onRestore={() => setPending({ kind: "restore", backup })}
                  onDelete={() => setPending({ kind: "delete", backup })}
                />
              )}
            </SortedTable>
          );
        }}
      </Loaded>
      {pending?.kind === "restore" ? (
        <RestoreDialog
          backup={pending.backup}
          servers={stoppedBy(pending.backup, volumes)}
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
        loading={backUp.isPending}
        onClick={() => backUp.mutate(only.id)}
      >
        <Icon name="archive" />
        Back up now
      </GatedButton>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="sm" loading={backUp.isPending} />}>
        <Icon name="archive" />
        Back up now
        <Icon name="chevronDown" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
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
  const volumes = remoteOf(
    useQuery({ ...volumesQuery(unit.projectId), enabled: ids !== null }),
    (data) => data.volumes.filter((volume) => ids?.has(volume.id) === true),
  );
  return (
    <>
      {volumes.state === "failed" ? (
        <ProblemBanner
          title="Could not load this server's volumes"
          hint="Backups are listed without their volume names."
          error={volumes.error}
          onRetry={volumes.retry}
        />
      ) : null}
      <Backups org={org} unit={unit} ids={ids} volumes={dataOf(volumes) ?? []} />
    </>
  );
}
