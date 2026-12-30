import { Archives, type Backups, Bytes, type Ids, Retention, type Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

import { plural } from "../ui/format.ts";
import type { IconName } from "../ui/Icons.ts";
import { formatExact } from "../ui/RelativeTime.ts";

type Backup = Backups.Backup;
type Volume = Runtime.Volume;

/** What a backup or an export does to running servers, where people choose one. */
export const PAUSES =
  "Servers pause briefly while their volume is copied. Games that can save on command save first. The copy of any other game holds its last autosave. If the node cannot copy a large volume that quickly, the backup fails and says what to do.";

export const nounOf = ({ kind }: Pick<Backup, "kind">) =>
  kind === "uploaded" ? "upload" : kind === "export" ? "export" : "backup";

/** Tells a name from the words around it. */
export const theServers = (names: ReadonlyArray<string>) =>
  `${names.length === 1 ? "server" : "servers"} ${listed(names)}`;

export const listed = (names: ReadonlyArray<string>) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

export const KINDS: Readonly<
  Record<Backup["kind"], { readonly label: string; readonly icon: IconName }>
> = {
  scheduled: { label: "Scheduled", icon: "calendar" },
  manual: { label: "Manual", icon: "archive" },
  safety: { label: "Safety", icon: "shield" },
  export: { label: "Export", icon: "download" },
  uploaded: { label: "Uploaded", icon: "upload" },
};

const STATES = {
  running: { label: "Running", variant: "info" },
  done: { label: "Ready", variant: "success" },
  failed: { label: "Failed", variant: "destructive" },
  deleting: { label: "Deleting", variant: "secondary" },
  missing: { label: "Missing", variant: "destructive" },
} as const satisfies Record<
  Backup["state"],
  { readonly label: string; readonly variant: "info" | "success" | "destructive" | "secondary" }
>;

export const isExpired = ({ state, expiresAt }: Backup, now: number) =>
  state === "done" && expiresAt !== null && DateTime.toEpochMillis(expiresAt) <= now;

export const statusOf = (backup: Backup, now: number) => {
  if (isExpired(backup, now)) return { label: "Expired", variant: "secondary" } as const;
  if (backup.kind === "uploaded" && backup.state === "running")
    return { label: "Uploading", variant: "info" } as const;
  return STATES[backup.state];
};

export const destinationLabel = (destination: Backups.BackupDestination) =>
  destination.kind === "local" ? "This node" : `S3: ${destination.bucket}`;

export const unfinishedReason = (backup: Backup, now: number): string | null => {
  const noun = nounOf(backup);
  if (isExpired(backup, now)) return `This ${noun} has expired.`;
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

export const isRestorePoint = ({ kind, state }: Pick<Backup, "kind" | "state">) =>
  state === "done" && !Retention.isTransfer(kind);

const FILTERS: ReadonlyArray<{
  readonly value: string;
  readonly label: string;
  readonly matches: (backup: Backup) => boolean;
}> = [
  { value: "all", label: "All entries", matches: () => true },
  { value: "restore-points", label: "Restore points", matches: isRestorePoint },
  {
    value: "problems",
    label: "Problems",
    matches: ({ state }) => state === "failed" || state === "missing",
  },
  { value: "manual", label: "Manual", matches: ({ kind }) => kind === "manual" },
  { value: "scheduled", label: "Scheduled", matches: ({ kind }) => kind === "scheduled" },
  { value: "safety", label: "Safety", matches: ({ kind }) => kind === "safety" },
  { value: "transfers", label: "Transfers", matches: ({ kind }) => Retention.isTransfer(kind) },
];

export const filterBackups = (backups: ReadonlyArray<Backup>, picked: string) => {
  const volumes = new Map(backups.map(({ volume }) => [volume.id, volume.name]));
  const filters = [
    ...FILTERS.map((filter) => ({ ...filter, ofVolume: false })),
    ...Array.from(volumes, ([value, label]) => ({
      value,
      label,
      ofVolume: true,
      matches: ({ volume }: Backup) => volume.id === value,
    })),
  ];
  const matches = filters.find(({ value }) => value === picked)?.matches ?? (() => false);
  return {
    choices: filters
      .map(({ value, label, ofVolume, matches: matchesIt }) => ({
        value,
        label,
        ofVolume,
        count: backups.filter(matchesIt).length,
      }))
      .filter(
        ({ value, count }) =>
          value === "all" || value === picked || (count > 0 && count < backups.length),
      ),
    rows: backups.filter(matches),
  };
};

const unknownText = (count: number) => `${plural(count, "archive")} of unknown size`;

/** Bytes on the node's own disk and in a bucket are paid for apart, so both are named. */
export const storageTotal = (backups: ReadonlyArray<Backup>) => {
  const kept = backups.filter(({ state }) => state !== "failed" && state !== "missing");
  const sized = kept.filter(({ state, sizeBytes }) => state !== "running" && sizeBytes !== null);
  const unknown = kept.length - sized.length;
  const sizes = Object.groupBy(sized, ({ destination }) => destination.kind);
  const bytesOf = (rows: ReadonlyArray<Backup>) =>
    rows.reduce((sum, { sizeBytes }) => sum + (sizeBytes ?? 0), 0);
  if (sized.length === 0)
    return { bytes: null, rest: unknown === 0 ? "No archives stored" : unknownText(unknown) };
  const { local, s3 } = sizes;
  const where =
    local !== undefined && s3 !== undefined
      ? ` stored: ${Bytes.format(bytesOf(local))} on this node, ${Bytes.format(bytesOf(s3))} on S3`
      : local === undefined
        ? " on S3"
        : " on this node";
  return {
    bytes: bytesOf(sized),
    rest: `${where}${unknown === 0 ? "" : `, plus ${unknownText(unknown)}`}`,
  };
};

/** The node allocates a volume the first time a server uses it. */
export const holdsData = ({ allocation }: Volume) =>
  allocation !== null && allocation.quota !== null;

export const serversOf = ({ mounters }: Volume) => [
  ...new Set(mounters.map(({ unitName }) => unitName)),
];

/** The node takes no safety backup of a volume whose last restore stopped halfway. */
const UNFINISHED =
  "This archive replaces the unfinished files on the volume. Alloco keeps no copy of those.";

export const importNotice = (volume: Volume) => {
  const managed = "Managed files are written again when its servers start.";
  if (volume.incomplete !== undefined) return `${UNFINISHED} ${managed}`;
  return `All files in ${volume.name} will be deleted and replaced with the archive. ${managed}${holdsData(volume) ? " A safety backup is taken first." : ""}`;
};

export const restoreNotice = (volume: Volume | null) => {
  if (volume === null)
    return "The volume is still loading, or it no longer exists. You can restore once Alloco finds it.";
  if (volume.incomplete !== undefined) return UNFINISHED;
  return holdsData(volume)
    ? "Alloco takes a safety backup, then replaces every file on the volume with this archive."
    : "Alloco prepares this empty volume and extracts the archive. There is no existing data to back up.";
};

export const restoreTitle = (
  backup: Backup,
  into: string | null,
  state: Runtime.Operation["state"] | "unsent" | null,
) => {
  const running = state === null || state === "running";
  if (backup.kind === "uploaded") {
    const place = into ?? "the volume";
    if (state === "unsent") return `Import into ${place}?`;
    if (state === "done") return `Imported into ${place}`;
    return running ? `Importing into ${place}…` : `Import into ${place} did not finish`;
  }
  if (state === "unsent") return `Restore ${into ?? "this backup"}?`;
  const what = `backup from ${formatExact(backup.createdAt)}`;
  if (state === "done") return `Restored ${what}`;
  return running ? `Restoring ${what}…` : `Restore of ${what} did not finish`;
};

/** `servers` is null when the volume is hidden from this person. */
export const restoreHint = (
  servers: ReadonlyArray<string> | null,
  importing: boolean,
  startAgain: boolean,
) => {
  const action = importing ? "import" : "restore";
  const stops =
    servers === null
      ? `The ${action} stops all active servers using this volume.`
      : `The ${theServers(servers)} will stop during the ${action}.`;
  return `${stops} ${startAgain ? "Only servers that were active will restart." : "They will stay stopped afterwards."}`;
};

export const importHint = (servers: ReadonlyArray<string>, startAgain: boolean) =>
  startAgain
    ? `The ${theServers(servers)} will stop during the import and start again once files are extracted.`
    : `The ${theServers(servers)} will stay stopped after the import finishes.`;

export const uploadRefusal = (
  volume: Volume,
  file: { readonly name: string; readonly size: number },
) => {
  if (file.size === 0) return `${file.name} is empty.`;
  const limit = Math.min(Archives.archiveRoomOf(volume.capBytes), Retention.UPLOAD_MAX_BYTES);
  return file.size > limit
    ? `${file.name} is larger than ${Bytes.format(limit)}, the largest archive ${volume.name} can take.`
    : null;
};

export const archiveHref = (backupId: Ids.BackupId) => `/api/backups/${backupId}/archive`;
