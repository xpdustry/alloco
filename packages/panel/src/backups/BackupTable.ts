import { Backups } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import type { Html } from "effect/ui/html";

import type { Gate } from "../operations/accessChecks.ts";
import { Badge } from "../ui/Badge.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { DataSize } from "../ui/DataSize.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { dayHeading, formatExact, formatRelative, RelativeTime } from "../ui/RelativeTime.ts";
import { COLUMN_CELL, COLUMN_ROW, type Sort, SortedTable, sortedRows } from "../ui/SortedTable.ts";
import { withSecrets } from "./backupAccess.ts";
import { isExpired, KINDS, statusOf, unfinishedReason } from "./backupWording.ts";

type Backup = Backups.Backup;

const SORTS = {
  Created: ({ createdAt }: Backup) => DateTime.toEpochMillis(createdAt),
  Volume: ({ volume }: Backup) => volume.name,
  Size: ({ sizeBytes }: Backup) => sizeBytes,
};

const COLUMNS = [
  { id: "Created", label: "Created", sorts: true, className: "w-25 @4xl:w-40" },
  { id: "Type", label: "Type", className: "w-16 @4xl:w-35 @max-3xl:sr-only" },
  { id: "Volume", label: "Volume", sorts: true },
  { id: "Destination", label: "Destination", className: "@max-3xl:sr-only @3xl:@max-4xl:px-2" },
  { id: "Size", label: "Size", sorts: true, end: true, className: "w-23 @4xl:w-26" },
  { id: "Status", label: "Status", className: "w-24 @4xl:w-26 @max-3xl:sr-only" },
  {
    id: "Actions",
    label: "Actions",
    hidden: true,
    className: "w-14 pointer-coarse:w-17 @max-3xl:sr-only",
  },
] as const;

/** Holds the first line of a value where it was as the rest unfolds. */
const UNFOLDS = "@3xl:py-2 @3xl:@max-4xl:py-2.5 @3xl:pointer-coarse:py-0";

const CELL = cn(COLUMN_CELL, "@max-3xl:h-auto! @max-3xl:min-w-0 @max-3xl:px-0!");

const clockOf = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", hour: "2-digit", minute: "2-digit" });

const aboutBackup = ({ volume, kind, createdAt }: Backup) =>
  `${volume.name} (${kind}, ${formatExact(createdAt)})`;

const Created = <M>(h: Html.H<M>, { id, createdAt }: Backup, now: DateTime.Utc) =>
  Hint(h, {
    key: `created-${id}`,
    props: {
      text: `${formatExact(createdAt)} (${formatRelative(createdAt, now)})`,
      look: "relative inline-flex cursor-help items-baseline gap-1.5 rounded-sm text-left whitespace-nowrap tabular-nums focus-ring pointer-coarse:pointer-events-none @3xl:@max-4xl:flex-col @3xl:@max-4xl:gap-0",
    },
    slots: {
      content: [
        h.span
          .class("font-medium @4xl:w-18 phone:text-sm phone:font-semibold")
          .children(dayHeading(createdAt, now).label),
        h.time
          .class("font-mono text-muted-foreground tabular-nums")
          .attr("datetime", DateTime.formatIso(createdAt))
          .children(clockOf(createdAt)),
      ],
    },
  });

const ManagedMark = <M>(h: Html.H<M>, { id }: Backup) =>
  InfoPopover(h, {
    key: `managed-${id}`,
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({
            element: PlainButton(h).class(
              "touch-target relative -mx-1 grid size-6 place-items-center rounded text-warning focus-ring hover:bg-warning/10 @3xl:-my-1 pointer-coarse:size-9",
            ),
            openOnHover: true,
            delay: 300,
          })
          .attrs({ "aria-label": "Managed files" })
          .children(Icon(h, "filePen", "size-3.5")),
        popover
          .portal(h.div)
          ?.children(
            popover
              .positioner(h.div.class(INFO_POSITIONER))
              .children(
                popover
                  .popup(h.div.class(INFO_POPUP.note))
                  .attr("aria-label", "Managed files")
                  .children("This backup includes managed files. They may contain secret values."),
              ),
          ),
      ),
  });

const Destination = <M>(h: Html.H<M>, { id, destination }: Backup) =>
  destination.kind === "local"
    ? h.span
        .class("copy-line gap-1.5 align-middle whitespace-nowrap text-muted-foreground")
        .children(Icon(h, "storage", "size-3.5"), "This node")
    : h.div
        .class(
          "flex min-w-0 items-start gap-1 @max-3xl:justify-end @max-3xl:unfold-ends @max-[23rem]:justify-start",
        )
        .children(
          h.span.class("copy-line shrink-0 text-muted-foreground").children("S3"),
          CopyValue(h, {
            key: `bucket-${id}`,
            props: { what: "Bucket name", text: destination.bucket, long: "unfold" },
          }),
        );

interface BackupRights {
  readonly restore: (backup: Backup) => Gate;
  readonly download: Gate;
  readonly secrets: Gate;
  readonly remove: Gate;
}

const noted = ({ allowed, reason }: Gate) =>
  allowed ? {} : { disabled: true, ...(reason === null ? {} : { note: reason }) };

const actionOn = (backup: Backup, own: Gate, secrets: Gate, doing: string, now: number): Gate => {
  const unfinished = unfinishedReason(backup, now);
  if (unfinished !== null) return { allowed: false, reason: unfinished };
  return withSecrets(backup, own, secrets, doing);
};

const actionsOf = (backup: Backup, rights: BackupRights, now: number): ReadonlyArray<MenuEntry> => {
  const busy = backup.state === "running" || backup.state === "deleting";
  const { secrets } = rights;
  return [
    ...(backup.kind === "export"
      ? []
      : [
          {
            value: "restore",
            label: backup.kind === "uploaded" ? "Import…" : "Restore…",
            icon: "restart",
            ...noted(actionOn(backup, rights.restore(backup), secrets, "restore", now)),
          } as const,
        ]),
    ...(backup.kind === "uploaded"
      ? []
      : [
          {
            value: "download",
            label: "Download archive",
            icon: "download",
            ...noted(actionOn(backup, rights.download, secrets, "download", now)),
          } as const,
        ]),
    {
      value: "delete",
      label: "Delete…",
      icon: "trash",
      danger: true,
      separated: true,
      ...noted(busy ? { allowed: false, reason: unfinishedReason(backup, now) } : rights.remove),
    },
  ];
};

interface TableOptions<M> {
  readonly rows: ReadonlyArray<Backup>;
  readonly now: DateTime.Utc;
  readonly sort: Sort;
  readonly rights: BackupRights;
  readonly onSort: (by: string) => M;
  readonly onPick: (action: string, backup: Backup) => M;
}

const BackupRow = <M>(h: Html.H<M>, backup: Backup, options: TableOptions<M>) => {
  const { now, rights, onPick } = options;
  const at = DateTime.toEpochMillis(now);
  const status = statusOf(backup, at);
  const kind = KINDS[backup.kind];
  const offsite = backup.destination.kind === "s3";
  return h.tr
    .key(backup.id)
    .class(
      cn(
        COLUMN_ROW,
        "copy-room @max-3xl:grid @max-3xl:items-center @max-3xl:gap-x-2 @max-3xl:gap-y-0.5 @max-3xl:px-4 @max-3xl:py-2 phone:@max-3xl:gap-y-0 phone:@max-3xl:py-1",
        offsite ? "@max-3xl:grid-cols-backup-offsite" : "@max-3xl:grid-cols-backup-local",
        status.variant === "destructive" && "phone:bg-destructive/5",
      ),
    )
    .children(
      h.td
        .class(
          CELL,
          "@3xl:@max-4xl:py-1.5 phone:@max-3xl:flex phone:@max-3xl:min-h-10 phone:@max-3xl:items-center",
        )
        .children(Created(h, backup, now)),
      h.td.class(CELL, "py-1 @max-3xl:col-start-1 @max-3xl:row-start-2 @max-3xl:py-0").children(
        h.div
          .class("flex items-center gap-1.5")
          .children(
            Icon(h, kind.icon, "size-3.5 text-muted-foreground"),
            h.span.class("@3xl:@max-4xl:sr-only").children(kind.label),
            backup.includesManagedFiles ? ManagedMark(h, backup) : null,
          ),
        backup.expiresAt !== null && backup.state === "done" && !isExpired(backup, at)
          ? h.span.class("mt-0.5 block text-2xs text-muted-foreground").children(
              "Expires ",
              RelativeTime(h, {
                key: `expires-${backup.id}`,
                props: { at: backup.expiresAt },
              }),
            )
          : null,
      ),
      h.td
        .class(
          CELL,
          UNFOLDS,
          "@max-3xl:col-start-1 @max-3xl:row-start-3 @max-3xl:self-start",
          offsite && "@max-[23rem]:col-span-2",
        )
        .children(
          CopyValue(h, {
            key: `volume-${backup.id}`,
            props: { what: "Volume name", text: backup.volume.name, long: "unfold" },
          }),
          backup.saveUnconfirmed
            ? h.span.class("mt-0.5 block text-2xs text-warning").children("Save not confirmed")
            : null,
        ),
      h.td
        .class(
          CELL,
          UNFOLDS,
          "@max-3xl:col-start-2 @max-3xl:row-start-3 @max-3xl:self-start @max-3xl:text-right @3xl:@max-4xl:px-2",
          offsite && "@max-[23rem]:col-span-2 @max-[23rem]:col-start-1 @max-[23rem]:row-start-4",
        )
        .children(Destination(h, backup)),
      h.td
        .class(
          CELL,
          "text-right whitespace-nowrap text-muted-foreground @max-3xl:col-start-2 @max-3xl:row-start-2",
        )
        .children(
          backup.sizeBytes === null
            ? "–"
            : DataSize(h, { key: `size-${backup.id}`, props: { bytes: backup.sizeBytes } }),
        ),
      h.td
        .class(
          CELL,
          "@max-3xl:col-start-2 @max-3xl:row-start-1 @max-3xl:mr-8 @max-3xl:text-right phone:@max-3xl:mr-9",
        )
        .children(Badge(h, { variant: status.variant }).children(status.label)),
      h.td
        .class(
          CELL,
          "text-right @max-3xl:absolute @max-3xl:top-1 @max-3xl:right-4 phone:@max-3xl:top-1.5",
        )
        .children(
          Menu(h, {
            key: `menu-${backup.id}`,
            props: {
              endsRow: true,
              label: `Backup actions for ${aboutBackup(backup)}`,
              entries: actionsOf(backup, rights, at),
            },
            onEmit: { Picked: ({ value }) => onPick(value, backup) },
            slots: { trigger: null, footer: null },
          }),
        ),
    );
};

export const BackupTable = <M>(h: Html.H<M>, options: TableOptions<M>) =>
  SortedTable(h, {
    label: "Backups",
    layout: "columns",
    className: "table-fixed text-xs @max-3xl:compact-sort",
    columns: COLUMNS,
    sort: options.sort,
    onSort: options.onSort,
    rows: sortedRows(options.rows, options.sort, SORTS).map((row) => BackupRow(h, row, options)),
  });
