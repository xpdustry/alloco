import type { Backups } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import type { Html } from "effect/ui/html";

import type { Gate } from "../operations/accessChecks.ts";
import { Badge } from "../ui/Badge.ts";
import { Icon } from "../ui/Icons.ts";
import { InfoNote } from "../ui/InfoNote.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { formatExact, RelativeTime } from "../ui/RelativeTime.ts";
import { withSecrets } from "./backupAccess.ts";
import { BackupEntry, BackupRows } from "./BackupEntry.ts";
import { isExpired, KINDS, nounOf, statusOf, unfinishedReason } from "./backupWording.ts";

type Backup = Backups.Backup;

interface BackupRights {
  readonly restore: (backup: Backup) => Gate;
  readonly download: Gate;
  readonly secrets: Gate;
  readonly remove: Gate;
}

const noted = ({ allowed, reason }: Gate) =>
  allowed ? {} : { disabled: true, ...(reason === null ? {} : { note: reason }) };

const actionsOf = (backup: Backup, rights: BackupRights, now: number): ReadonlyArray<MenuEntry> => {
  const { kind, state } = backup;
  const unfinished = unfinishedReason(backup, now);
  const gate = (own: Gate, doing: string): Gate =>
    unfinished === null
      ? withSecrets(backup, own, rights.secrets, doing)
      : { allowed: false, reason: unfinished };
  const busy = state === "running" || state === "deleting";
  const restore: MenuEntry = {
    value: "restore",
    label: kind === "uploaded" ? "Import…" : "Restore…",
    icon: "restart",
    ...noted(gate(rights.restore(backup), "restore")),
  };
  const download: MenuEntry = {
    value: "download",
    label: "Download archive",
    icon: "download",
    ...noted(gate(rights.download, "download")),
  };
  return [
    ...(kind === "export" ? [] : [restore]),
    ...(kind === "uploaded" ? [] : [download]),
    {
      value: "delete",
      label: "Delete…",
      icon: "trash",
      danger: true,
      separated: true,
      ...noted(busy ? { allowed: false, reason: unfinished } : rights.remove),
    },
  ];
};

const warningsOf = ({ includesManagedFiles, saveUnconfirmed }: Backup) =>
  [
    saveUnconfirmed ? "The server did not confirm that it saved" : null,
    includesManagedFiles ? "With managed files, which may contain secret values" : null,
  ].filter((warning) => warning !== null);

const BackupRow = <M>(
  h: Html.H<M>,
  backup: Backup,
  options: {
    readonly now: DateTime.Utc;
    readonly rights: BackupRights;
    readonly onPick: (action: string, backup: Backup) => M;
  },
) => {
  const { id, kind, volume, createdAt, sizeBytes, expiresAt, destination } = backup;
  const now = DateTime.toEpochMillis(options.now);
  const status = statusOf(backup, now);
  const warnings = warningsOf(backup);
  return BackupEntry(h, {
    id,
    icon: KINDS[kind].icon,
    kind: nounOf(backup) === "backup" ? `${KINDS[kind].label} backup` : KINDS[kind].label,
    sizeBytes,
    children: [
      h.div.class("flex items-center gap-2 text-sm text-foreground").children(
        h.span.class("font-medium").children(volume.name),
        status.label === "Ready"
          ? null
          : Badge(h, { variant: status.variant }).children(status.label),
        warnings.length === 0
          ? null
          : InfoNote(h, {
              key: `warnings:${id}`,
              look: "text-warning-foreground",
              label: warnings.join(". "),
              children: [Icon(h, "alert", "size-3.5")],
              note: warnings.map((line) => h.p.key(line).children(line)),
            }),
      ),
      h.div.class("flex flex-wrap items-baseline gap-x-3").children(
        RelativeTime(h, { key: `created:${id}`, props: { at: createdAt } }),
        destination.kind === "local"
          ? null
          : InfoNote(h, {
              key: `destination:${id}`,
              look: "underline decoration-muted-foreground/50 decoration-dotted underline-offset-4",
              label: `In the S3 bucket ${destination.bucket}`,
              children: ["S3"],
              note: [h.p.class("wrap-anywhere").children(`In the S3 bucket ${destination.bucket}`)],
            }),
        expiresAt === null || backup.state !== "done" || isExpired(backup, now)
          ? null
          : h.span
              .class("whitespace-nowrap")
              .children(
                "Expires ",
                RelativeTime(h, { key: `expires:${id}`, props: { at: expiresAt } }),
              ),
      ),
    ],
    menu: [
      Menu(h, {
        key: `menu:${id}`,
        props: {
          endsRow: true,
          label: `Backup actions for ${volume.name} (${kind}, ${formatExact(createdAt)})`,
          entries: actionsOf(backup, options.rights, now),
        },
        onEmit: { Picked: ({ value }) => options.onPick(value, backup) },
      }),
    ],
  });
};

export const BackupList = <M>(
  h: Html.H<M>,
  options: { readonly rows: ReadonlyArray<Backup> } & Parameters<typeof BackupRow<M>>[2],
) =>
  BackupRows(
    h,
    "Backups",
    options.rows.map((backup) => BackupRow(h, backup, options)),
  );
