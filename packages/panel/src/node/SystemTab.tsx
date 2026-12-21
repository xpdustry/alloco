import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  systemBackupsQuery,
  systemStatusQuery,
  useCreateSystemBackup,
  useDeleteSystemBackup,
} from "../api/system.ts";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyValue } from "../ui/CopyValue.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { FieldRow } from "../ui/FieldRow.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Group } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { DockerHubCard } from "./DockerHubCard.tsx";
import { NodeSettingsCard } from "./NodeSettingsCard.tsx";
import { RunSettings } from "./RunSettings.tsx";
import { UpdatesCard } from "./UpdatesCard.tsx";

type Backup = Schemas["SystemBackup"];

const CONTAINER: Readonly<
  Record<Schemas["GatewayContainerState"], { readonly label: string; readonly tone: DotTone }>
> = {
  running: { label: "Running", tone: "ok" },
  stopped: { label: "Stopped", tone: "danger" },
  paused: { label: "Paused", tone: "warn" },
  restarting: { label: "Restarting", tone: "warn" },
  missing: { label: "Not created", tone: "warn" },
  engine_offline: { label: "Engine offline", tone: "danger" },
  unmanaged: { label: "Unmanaged", tone: "idle" },
};

const KINDS: Readonly<
  Record<Schemas["SystemBackupKind"], { readonly label: string; readonly tone: BadgeTone }>
> = {
  manual: { label: "Manual", tone: "info" },
  scheduled: { label: "Scheduled", tone: "neutral" },
};

const SPANS: ReadonlyArray<readonly [string, number]> = [
  ["d", 86_400],
  ["h", 3600],
  ["min", 60],
];

const uptimeOf = (seconds: number): string => {
  const parts: Array<string> = [];
  let left = seconds;
  for (const [unit, size] of SPANS) {
    const whole = Math.floor(left / size);
    if (whole > 0 || parts.length > 0) parts.push(`${whole} ${unit}`);
    left -= whole * size;
  }
  return parts.length === 0 ? "Under a minute" : parts.slice(0, 2).join(" ");
};

function ContainerState({ container }: { readonly container: Schemas["GatewayContainer"] }) {
  const view = CONTAINER[container.state];
  return (
    <span className="inline-flex items-center gap-1.5">
      <StatusDot tone={view.tone} />
      {view.label}
    </span>
  );
}

function LastBackup({ backup }: { readonly backup: Backup | null }) {
  if (backup === null) return <span className="text-warning-foreground">Never</span>;
  return (
    <span className="flex flex-wrap gap-x-2">
      <Time at={backup.createdAt} /> <DataSize bytes={backup.sizeBytes} />
    </span>
  );
}

function Status({ status }: { readonly status: Schemas["SystemStatus"] }) {
  const { container } = status.gateway;
  return (
    <Group icon="pulse" title="Runtime">
      <FieldRow
        label="Uptime"
        description={
          <>
            alloco started <Time at={status.startedAt} />
          </>
        }
        value={uptimeOf(status.uptimeSeconds)}
      />
      <FieldRow
        label="Gateway container"
        description={
          container.startedAt ? (
            <>
              Gateway started <Time at={container.startedAt} />
            </>
          ) : undefined
        }
        value={<ContainerState container={container} />}
      />
      <FieldRow label="Gateway image">
        {container.image ? (
          <CopyValue text={container.image} what="Gateway image" long="unfold" />
        ) : (
          <span className="text-sm text-muted-foreground">None</span>
        )}
      </FieldRow>
      <FieldRow label="Last backup" value={<LastBackup backup={status.lastBackup} />} />
    </Group>
  );
}

const BACKUP_SORTS = {
  Created: (backup: Backup) => Date.parse(backup.createdAt),
  Size: (backup: Backup) => backup.sizeBytes,
};

function BackupRow({
  backup,
  onDelete,
}: {
  readonly backup: Backup;
  readonly onDelete: () => void;
}) {
  const kind = KINDS[backup.kind];
  const gate = useCapability({ action: "systemBackup.delete", targets: {} });
  return (
    <Tr>
      <Td className="py-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Time at={backup.createdAt} />
          <Badge tone={kind.tone}>{kind.label}</Badge>
          <span className="text-xs text-muted-foreground tabular-nums desk:hidden">
            <DataSize bytes={backup.sizeBytes} />
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 text-xs wrap-anywhere text-muted-foreground copy-room">
          <CopyValue text={backup.id} what="Backup ID" />
          <span className="inline-flex min-w-0 items-center gap-1.5">
            SHA-256
            <CopyValue
              text={backup.sha256}
              shown={`${backup.sha256.slice(0, 12)}…`}
              what="SHA-256"
            />
          </span>
        </div>
      </Td>
      <Td className="text-xs whitespace-nowrap text-muted-foreground tabular-nums phone:hidden">
        <DataSize bytes={backup.sizeBytes} />
      </Td>
      <Td className="text-right">
        <GatedButton
          gate={gate}
          variant="ghost"
          size="icon-sm"
          className="ends-row"
          aria-label="Delete backup"
          onClick={onDelete}
        >
          <Icon name="trash" />
        </GatedButton>
      </Td>
    </Tr>
  );
}

function Backups() {
  const backups = useQuery(systemBackupsQuery);
  const create = useCreateSystemBackup();
  const remove = useDeleteSystemBackup();
  const gate = useCapability({ action: "systemBackup.create", targets: {} });
  const [deleting, setDeleting] = useState<Backup | null>(null);
  return (
    <Group
      icon="database"
      title="Database backups"
      description="Backups include alloco.db. Keep master.key separately to decrypt secrets after a restore."
      actions={
        <GatedButton gate={gate} loading={create.isPending} onClick={() => create.mutate()}>
          <Icon name="archive" />
          Create backup
        </GatedButton>
      }
    >
      <Loaded query={backups} className="m-4">
        {({ backups: list }) =>
          list.length === 0 ? (
            <EmptyState icon="archive" title="No database backups yet" />
          ) : (
            <SortedTable
              columns={[
                "Created",
                { label: "Size", className: "phone:hidden" },
                { label: "Actions", hidden: true, className: "w-14 phone:w-16" },
              ]}
              className="phone:table-fixed"
              rows={list}
              sortBy={BACKUP_SORTS}
            >
              {(backup) => (
                <BackupRow key={backup.id} backup={backup} onDelete={() => setDeleting(backup)} />
              )}
            </SortedTable>
          )
        }
      </Loaded>
      {deleting === null ? null : (
        <ConfirmDialog
          title="Delete database backup?"
          confirmLabel="Delete backup"
          pending={remove.isPending}
          error={remove.error}
          onClose={() => {
            remove.reset();
            setDeleting(null);
          }}
          onConfirm={() => remove.mutate(deleting.id, { onSuccess: () => setDeleting(null) })}
        >
          <p>
            The alloco.db backup from <Time at={deleting.createdAt} /> (
            {Bytes.format(deleting.sizeBytes)}) will be permanently deleted from this node.
          </p>
        </ConfirmDialog>
      )}
    </Group>
  );
}

export function SystemTab() {
  const status = useQuery(systemStatusQuery);
  return (
    <div className="group-titles-stick contents">
      <UpdatesCard />
      <Loaded query={status}>{(loaded) => <Status status={loaded} />}</Loaded>
      <NodeSettingsCard />
      <RunSettings />
      <DockerHubCard />
      <Backups />
    </div>
  );
}
