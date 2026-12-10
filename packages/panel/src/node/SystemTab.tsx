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
import { Card, CardBody, CardHeader, Detail } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableId } from "../ui/CopyButton.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { DockerHubCard } from "./DockerHubCard.tsx";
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
    <>
      <Time at={backup.createdAt} />, {Bytes.format(backup.sizeBytes)}
    </>
  );
}

function Status({ status }: { readonly status: Schemas["SystemStatus"] }) {
  const { container } = status.gateway;
  return (
    <Card>
      <CardHeader title="Status" description="Node runtime and managed gateway container." />
      <CardBody>
        <dl className="grid gap-4 sm:grid-cols-4">
          <Detail label="Version" mono>
            {status.version}
          </Detail>
          <Detail label="Started">
            <Time at={status.startedAt} />
          </Detail>
          <Detail label="Uptime">{uptimeOf(status.uptimeSeconds)}</Detail>
          <Detail label="Gateway container">
            <ContainerState container={container} />
          </Detail>
          <Detail label="Gateway image" mono>
            {container.image ?? <span className="text-muted-foreground">None</span>}
          </Detail>
          <Detail label="Gateway started">
            {container.startedAt === null ? (
              <span className="text-muted-foreground">Never</span>
            ) : (
              <Time at={container.startedAt} />
            )}
          </Detail>
          <Detail label="Last backup">
            <LastBackup backup={status.lastBackup} />
          </Detail>
        </dl>
      </CardBody>
    </Card>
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
      <Td className="whitespace-nowrap">
        <Time at={backup.createdAt} />
      </Td>
      <Td>
        <Badge tone={kind.tone}>{kind.label}</Badge>
      </Td>
      <Td className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        {Bytes.format(backup.sizeBytes)}
      </Td>
      <Td className="font-mono text-xs whitespace-nowrap text-muted-foreground">
        <Tooltip content={backup.sha256}>
          <span>{backup.sha256.slice(0, 12)}…</span>
        </Tooltip>
      </Td>
      <Td className="max-w-48 text-muted-foreground">
        <CopyableId id={backup.id} what="Backup ID" />
      </Td>
      <Td className="text-right">
        <GatedButton
          gate={gate}
          variant="ghost"
          size="icon-sm"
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
    <Card>
      <CardHeader
        title="Database backups"
        description="Consistent snapshots of alloco.db. Backups exclude master.key, so keep it stored separately to decrypt secrets during a restore."
        actions={
          <GatedButton
            gate={gate}
            size="sm"
            loading={create.isPending}
            onClick={() => create.mutate()}
          >
            <Icon name="archive" />
            Create backup
          </GatedButton>
        }
      />
      <Loaded query={backups} className="m-4">
        {({ backups: list }) =>
          list.length === 0 ? (
            <EmptyState icon="archive" title="No database backups yet" />
          ) : (
            <SortedTable
              columns={[
                "Created",
                "Type",
                "Size",
                "SHA-256",
                "ID",
                { label: "Actions", hidden: true },
              ]}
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
    </Card>
  );
}

export function SystemTab() {
  const status = useQuery(systemStatusQuery);
  return (
    <>
      <Loaded query={status}>{(loaded) => <Status status={loaded} />}</Loaded>
      <UpdatesCard />
      <RunSettings />
      <DockerHubCard />
      <Backups />
    </>
  );
}
