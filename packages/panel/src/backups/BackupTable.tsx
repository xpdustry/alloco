import type { ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { Clock, dayHeading, formatRelative, Time, useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";

type Backup = Schemas["Backup"];

const KINDS: Readonly<Record<Backup["kind"], { readonly label: string; readonly icon: IconName }>> =
  {
    scheduled: { label: "Scheduled", icon: "calendar" },
    manual: { label: "Manual", icon: "archive" },
    safety: { label: "Safety", icon: "shield" },
    export: { label: "Export", icon: "download" },
    uploaded: { label: "Uploaded", icon: "upload" },
  };

const STATES: Readonly<
  Record<Backup["state"], { readonly label: string; readonly tone: BadgeTone }>
> = {
  running: { label: "Running", tone: "info" },
  done: { label: "Ready", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  deleting: { label: "Deleting", tone: "neutral" },
  missing: { label: "Missing", tone: "danger" },
};

const stateOf = (backup: Backup, expired: boolean) => {
  if (expired) return { label: "Expired", tone: "neutral" as const };
  if (backup.kind === "uploaded" && backup.state === "running") {
    return { label: "Uploading", tone: "info" as const };
  }
  return STATES[backup.state];
};

const SORTS = {
  Created: (backup: Backup) => Date.parse(backup.createdAt),
  Volume: (backup: Backup) => backup.volume.name,
  Size: (backup: Backup) => backup.sizeBytes,
};

const fullDate = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "long" });

function Created({ at, now }: { readonly at: string; readonly now: number }) {
  const day = dayHeading(at, now);
  if (day === null) return <Time at={at} />;
  return (
    <Tooltip
      content={`${fullDate.format(Date.parse(at))} (${formatRelative(at, now)})`}
      className="cursor-help items-baseline gap-1.5 whitespace-nowrap tabular-nums @2xl:@max-4xl:flex-col @2xl:@max-4xl:gap-0"
    >
      <span className="font-medium max-md:text-sm max-md:font-semibold @4xl:w-18">{day.label}</span>
      <Clock at={at} className="text-muted-foreground" />
    </Tooltip>
  );
}

function Kind({ backup }: { readonly backup: Backup }) {
  const kind = KINDS[backup.kind];
  return (
    <div className="flex items-center gap-1.5">
      <Icon name={kind.icon} className="size-3.5 text-muted-foreground" />
      {kind.label}
      {backup.includesManagedFiles ? (
        <Popover>
          <PopoverTrigger
            openOnHover
            delay={300}
            aria-label="Managed files"
            className="touch-target relative -mx-1 grid size-6 place-items-center rounded text-warning focus-ring hover:bg-warning/10 @2xl:-my-1 pointer-coarse:size-9"
          >
            <Icon name="filePen" className="size-3.5" />
          </PopoverTrigger>
          <PopoverContent aria-label="Managed files" className="w-60 px-3 py-2 text-xs">
            This backup includes managed files. They may contain secret values.
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}

function Destination({ destination }: { readonly destination: Backup["destination"] }) {
  return destination.kind === "local" ? (
    <span className="inline-flex items-center gap-1.5 align-middle whitespace-nowrap text-muted-foreground">
      <Icon name="disk" className="size-3.5" />
      This node
    </span>
  ) : (
    <div className="flex min-w-0 items-center gap-1 @max-2xl:justify-end">
      <span className="shrink-0 text-muted-foreground">S3</span>
      <CopyableValue what="Bucket name" text={destination.bucket} truncate />
    </div>
  );
}

function BackupRow({
  backup,
  now,
  actions,
}: {
  readonly backup: Backup;
  readonly now: number;
  readonly actions: (backup: Backup, expired: boolean) => ReactNode;
}) {
  const expired =
    backup.state === "done" && backup.expiresAt !== null && Date.parse(backup.expiresAt) <= now;
  const state = stateOf(backup, expired);
  return (
    <Tr
      className={cn(
        "relative @max-2xl:grid @max-2xl:grid-cols-2 @max-2xl:items-center @max-2xl:gap-x-2 @max-2xl:gap-y-0.5 @max-2xl:px-3 @max-2xl:py-2 max-md:@max-2xl:gap-y-0 max-md:@max-2xl:px-4 max-md:@max-2xl:py-1 pointer-coarse:[&_.copy-value]:min-h-11 @max-2xl:[&>td]:h-auto @max-2xl:[&>td]:px-0",
        state.tone === "danger" && "max-md:bg-destructive/5",
      )}
    >
      <Td className="max-md:@max-2xl:flex max-md:@max-2xl:min-h-10 max-md:@max-2xl:items-center @2xl:@max-4xl:py-1.5">
        <Created at={backup.createdAt} now={now} />
      </Td>
      <Td className="py-1 @max-2xl:col-start-1 @max-2xl:row-start-2 @max-2xl:py-0">
        <Kind backup={backup} />
        {backup.expiresAt !== null && !expired && backup.state === "done" ? (
          <span className="mt-0.5 block text-2xs text-muted-foreground">
            Expires <Time at={backup.expiresAt} />
          </span>
        ) : null}
      </Td>
      <Td className="@max-2xl:col-start-1 @max-2xl:row-start-3 @max-2xl:min-w-0">
        <CopyableValue
          className="touch-target"
          text={backup.volume.name}
          what="Volume name"
          truncate
        />
      </Td>
      <Td className="@max-2xl:col-start-2 @max-2xl:row-start-3 @max-2xl:min-w-0 @max-2xl:text-right @2xl:@max-4xl:px-2">
        <Destination destination={backup.destination} />
      </Td>
      <Td className="text-right whitespace-nowrap text-muted-foreground @max-2xl:col-start-2 @max-2xl:row-start-2">
        {backup.sizeBytes === null ? "–" : <DataSize bytes={backup.sizeBytes} />}
      </Td>
      <Td className="@max-2xl:col-start-2 @max-2xl:row-start-1 @max-2xl:mr-8 @max-2xl:text-right max-md:@max-2xl:mr-9">
        <Badge tone={state.tone}>{state.label}</Badge>
      </Td>
      <Td className="text-right @max-2xl:absolute @max-2xl:top-1 @max-2xl:right-2">
        {actions(backup, expired)}
      </Td>
    </Tr>
  );
}

export function BackupTable({
  rows,
  actions,
}: {
  readonly rows: ReadonlyArray<Backup>;
  readonly actions: (backup: Backup, expired: boolean) => ReactNode;
}) {
  const now = useNow();
  return (
    <SortedTable
      className="table-fixed text-xs @max-2xl:compact-sort"
      columns={[
        { label: "Created", className: "w-25 @4xl:w-40" },
        { label: "Type", className: "w-32 @4xl:w-35 @max-2xl:sr-only" },
        "Volume",
        { label: "Destination", className: "@max-2xl:sr-only @2xl:@max-4xl:px-2" },
        { label: "Size", end: true, className: "w-23 @4xl:w-26" },
        { label: "Status", className: "w-24 @4xl:w-26 @max-2xl:sr-only" },
        { label: "Actions", hidden: true, className: "w-13 pointer-coarse:w-17 @max-2xl:sr-only" },
      ]}
      rows={rows}
      sortBy={SORTS}
    >
      {(backup) => <BackupRow key={backup.id} backup={backup} now={now} actions={actions} />}
    </SortedTable>
  );
}
