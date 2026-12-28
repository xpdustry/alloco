import type { Backups } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import type { Html } from "effect/ui/html";

import type { Gate } from "../operations/accessChecks.ts";
import { Badge } from "../ui/Badge.ts";
import { PlainButton } from "../ui/Button.ts";
import { DataSize } from "../ui/DataSize.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { formatExact, RelativeTime } from "../ui/RelativeTime.ts";
import { withSecrets } from "./backupAccess.ts";
import { destinationLabel, isExpired, KINDS, statusOf, unfinishedReason } from "./backupWording.ts";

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

const Warnings = <M>(h: Html.H<M>, { id, includesManagedFiles, saveUnconfirmed }: Backup) => {
  const warnings = [
    saveUnconfirmed ? "The server did not confirm that it saved" : null,
    includesManagedFiles ? "With managed files, which may contain secret values" : null,
  ].filter((warning) => warning !== null);
  if (warnings.length === 0) return null;
  return InfoPopover(h, {
    key: `warnings:${id}`,
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({
            element: PlainButton(h).class(
              "relative rounded-sm text-warning-foreground focus-ring after:absolute after:-inset-2 pointer-coarse:after:-inset-3.5",
            ),
          })
          .attr("aria-label", warnings.join(". "))
          .children(Icon(h, "alert", "size-3.5")),
        popover
          .portal(h.div)
          ?.children(
            popover
              .positioner(h.div.class(INFO_POSITIONER))
              .children(
                popover
                  .popup(h.div.class(INFO_POPUP.note))
                  .children(warnings.map((warning) => h.p.key(warning).children(warning))),
              ),
          ) ?? null,
      ),
  });
};

const BackupRow = <M>(
  h: Html.H<M>,
  backup: Backup,
  options: {
    readonly now: DateTime.Utc;
    readonly rights: BackupRights;
    readonly onPick: (action: string, backup: Backup) => M;
  },
) => {
  const { id, kind, volume, createdAt, sizeBytes, expiresAt } = backup;
  const now = DateTime.toEpochMillis(options.now);
  const status = statusOf(backup, now);
  const facts = [
    RelativeTime(h, { key: `created:${id}`, props: { at: createdAt } }),
    KINDS[kind].label,
    backup.destination.kind === "local" ? null : destinationLabel(backup.destination),
    sizeBytes === null ? null : DataSize(h, { key: `size:${id}`, bytes: sizeBytes }),
  ].filter((fact) => fact !== null);
  return h.li
    .key(id)
    .class("flex items-center gap-3 px-4 py-2.5")
    .children(
      Icon(h, KINDS[kind].icon, "shrink-0 text-muted-foreground"),
      h.div
        .class("min-w-0 flex-1 text-xs wrap-anywhere text-muted-foreground")
        .children(
          h.div
            .class("flex items-center gap-2 text-sm text-foreground")
            .children(
              h.span.class("font-medium").children(volume.name),
              status.label === "Ready"
                ? null
                : Badge(h, { variant: status.variant }).children(status.label),
              Warnings(h, backup),
            ),
          h.p(...facts.flatMap((fact, at) => (at === 0 ? [fact] : [", ", fact]))),
          expiresAt === null || backup.state !== "done" || isExpired(backup, now)
            ? null
            : h.p("Expires ", RelativeTime(h, { key: `expires:${id}`, props: { at: expiresAt } })),
        ),
      Menu(h, {
        key: `menu:${id}`,
        props: {
          endsRow: true,
          label: `Backup actions for ${volume.name} (${kind}, ${formatExact(createdAt)})`,
          entries: actionsOf(backup, options.rights, now),
        },
        onEmit: { Picked: ({ value }) => options.onPick(value, backup) },
      }),
    );
};

export const BackupList = <M>(
  h: Html.H<M>,
  options: { readonly rows: ReadonlyArray<Backup> } & Parameters<typeof BackupRow<M>>[2],
) =>
  h.ul
    .class("divide-y divide-border/60")
    .attr("aria-label", "Backups")
    .children(options.rows.map((backup) => BackupRow(h, backup, options)));
