import { Api, Backups, Bytes, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Transfers from "./ArchiveTransferClient.ts";
import * as Args from "./CliArgs.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";
import * as Parents from "./ResourceParentClient.ts";

const sizeText = (bytes: number | null) => (bytes === null ? "-" : Bytes.format(bytes));
const noteOf = ({ saveUnconfirmed }: Backups.Backup) =>
  saveUnconfirmed ? "The server did not confirm that it saved" : "-";

const destinationText = (destination: Backups.BackupDestination) =>
  destination.kind === "local"
    ? "local"
    : `s3://${destination.bucket}/${destination.prefix} (${destination.region}, ${destination.integrationId})`;

const backups = Render.presenter({
  item: Backups.Backup,
  list: Backups.BackupList,
  snapshot: { schema: Backups.BackupSnapshot, get: (s) => s.backup },
  items: (l) => l.backups,
  headers: [
    "BACKUP",
    "KIND",
    "STATE",
    "VOLUME",
    "SIZE",
    "MANAGED FILES",
    "CREATED",
    "EXPIRES",
    "NOTE",
  ],
  row: (b) => [
    b.id,
    b.kind,
    b.state,
    b.volume.name,
    sizeText(b.sizeBytes),
    b.includesManagedFiles ? "included" : "-",
    Render.when(b.createdAt),
    Render.when(b.expiresAt),
    noteOf(b),
  ],
  fields: (b) => [
    ["id", b.id],
    ["project", b.projectId],
    ["volume", `${b.volume.name} (${b.volume.id})`],
    ["kind", b.kind],
    ["state", b.state],
    ["policy", Render.orDash(b.policyId)],
    ["destination", destinationText(b.destination)],
    ["size", sizeText(b.sizeBytes)],
    ["format", Render.orDash(b.format)],
    ["sha-256", Render.orDash(b.sha256)],
    ["managed files", b.includesManagedFiles ? "included" : "excluded"],
    ["created", Render.when(b.createdAt)],
    ["finished", Render.when(b.finishedAt)],
    ["expires", Render.when(b.expiresAt)],
    ["note", noteOf(b)],
  ],
});

const backupId = Args.argument("backup", Ids.BackupId, "Backup ID (bak_...)");

const showBackedUp = Calls.outcome(Backups.BackupAccepted, ({ operationId, backupId }, ended) => [
  ended === null
    ? `backing up as ${backupId}; ${Calls.startedLine(operationId)}`
    : `backed up as ${backupId} (${operationId})`,
]);

const showRestored = (backup: Ids.BackupId) =>
  Calls.outcome(Backups.OperationAccepted, ({ operationId }, ended) => [
    ended === null
      ? `restoring ${backup}; ${Calls.startedLine(operationId)}`
      : `restored ${backup} (${operationId})`,
  ]);

const decodeDownload = HttpApiClient.decodeResponse(Api, {
  group: "backups",
  endpoint: "downloadBackup",
});

const backupList = Res.readCmd(
  "list",
  "List volume backups in a project",
  { project: Args.projectFlag },
  (api, { project }) => api.backups.listBackups({ params: { projectId: project } }),
  backups.list,
);

const backupGet = Res.readCmd(
  "get",
  "Show a backup's state, size, checksum, and destination",
  { backup: backupId },
  (api, { backup }) => api.backups.getBackup({ params: { backupId: backup } }),
  backups.snapshot,
);

const backupCreate = Command.make("create", { volume: Args.volume }, ({ volume }) =>
  Calls.sendFollowed((api) =>
    api.backups.backUpVolume({ params: { volumeId: volume }, query: {} }),
  ).pipe(Effect.flatMap(showBackedUp)),
).pipe(
  Command.withDescription(
    `Back up a volume now, and wait until the backup is stored. ${Backups.PAUSES}`,
  ),
);

const backupDelete = Res.deleteCmd(
  "delete",
  "Delete a volume backup",
  { backup: backupId },
  (api, { backup }) => api.backups.deleteBackup({ params: { backupId: backup } }),
  ({ backup }) => [`deleted ${backup}`, { backupId: backup }],
);

const backupRestore = Command.make(
  "restore",
  {
    backup: backupId,
    into: Args.optFlag(
      "into",
      Ids.VolumeId,
      "Volume (vol_...) of the backup's project to restore into (default: the backed-up volume)",
    ),
    keepStopped: Args.boolFlag(
      "keep-stopped",
      "Leave the servers mounting the volume stopped afterwards",
    ),
  },
  ({ backup, into, keepStopped }) =>
    Calls.sendFollowed((api) =>
      api.backups.restoreBackup({
        params: { backupId: backup },
        payload: { ...Args.some("volumeId", into), ...(keepStopped ? { keepStopped } : {}) },
      }),
    ).pipe(Effect.flatMap(showRestored(backup))),
).pipe(
  Command.withDescription(
    "Stop servers using the volume, take a safety backup and restore the files. Unless you pass --keep-stopped, request a restart without waiting for readiness. A backup that includes managed files requires secrets.manage on the project",
  ),
);

const backupDownload = Command.make(
  "download",
  {
    backup: backupId,
    out: Flag.String("out").pipe(
      Flag.withMetavar("FILE"),
      Flag.withDescription(
        "Where to write the archive, a zstd-compressed tar (.tar.zst, open with tar --zstd -xf; backups from before compression are a plain .tar); - writes it to stdout",
      ),
    ),
  },
  ({ backup, out }) =>
    Effect.gen(function* () {
      const api = yield* Client.connect;
      const response = yield* Calls.call(
        api.backups.downloadBackup({ params: { backupId: backup }, responseMode: "response-only" }),
      );
      yield* Transfers.save(response, out, {
        decode: decodeDownload,
        what: backup,
        shown: "downloading",
        details: { backupId: backup, path: out },
      });
    }),
).pipe(
  Command.withDescription(
    "Download a finished backup's archive. S3 backups were verified by size and ETag when uploaded, not read back. One that includes managed files requires secrets.manage on the project",
  ),
);

const tierText = (tiers: Backups.BackupTiers) =>
  Arr.join(
    Arr.map(Object.entries(tiers), ([tier, kept]) => `${kept} ${tier}`),
    ", ",
  ) || "-";

const policies = Render.presenter({
  item: Backups.BackupPolicy,
  list: Backups.BackupPolicyList,
  items: (l) => l.policies,
  headers: ["POLICY", "NAME", "KEEPS", "DESTINATION"],
  row: (p) => [p.id, p.name, tierText(p.tiers), destinationText(p.destination)],
});

const policyId = Args.argument("policy", Ids.BackupPolicyId, "Backup policy ID (bpl_...)");

const tiers = Args.pairs(
  "keep",
  "TIER=COUNT",
  `Scheduled backups a tier keeps; tiers: ${Arr.join(Object.keys(Backups.BackupTiers.fields), ", ")}`,
  Schema.FiniteFromString,
  Backups.BackupTiers,
);

const S3 = Backups.BackupDestination.members[1];

const destinationFlags = {
  local: Args.boolFlag("local", "Keep backups in the node's own backup directory"),
  s3: Args.optFlag("s3", Ids.IntegrationId, "Keep backups in a bucket through this S3 integration"),
  bucket: Args.optFlag("bucket", S3.fields.bucket, "S3 bucket name"),
  region: Args.optFlag("region", S3.fields.region, "S3 region"),
  prefix: Args.optFlag("prefix", S3.fields.prefix, "Key prefix inside the bucket (default: none)"),
};

type DestinationFlags = Command.Command.Config.Infer<typeof destinationFlags>;

const destinationOf = Effect.fn("Backups.destinationOf")(function* (given: DestinationFlags) {
  const detailed =
    Option.isSome(given.bucket) || Option.isSome(given.region) || Option.isSome(given.prefix);
  if (given.local && (Option.isSome(given.s3) || detailed)) {
    return yield* usage("--local takes no S3 flags");
  }
  if (given.local) return Option.some<Backups.BackupDestination>({ kind: "local" });
  if (Option.isNone(given.s3)) {
    return detailed
      ? yield* usage("pass --s3 INTEGRATION with the bucket flags")
      : Option.none<Backups.BackupDestination>();
  }
  if (Option.isNone(given.bucket) || Option.isNone(given.region)) {
    return yield* usage("--s3 needs --bucket and --region");
  }
  return Option.some<Backups.BackupDestination>({
    kind: "s3",
    integrationId: given.s3.value,
    bucket: given.bucket.value,
    region: given.region.value,
    prefix: Option.getOrElse(given.prefix, () => ""),
  });
});

const listedRevision = (api: Client.V1, org: Ids.OrgId, policy: Ids.BackupPolicyId) =>
  api.backups.listBackupPolicies({ params: { orgId: org } }).pipe(
    Effect.flatMap((list) =>
      Option.match(
        Arr.findFirst(list.policies, (one) => one.id === policy),
        {
          onNone: () => stop(EXIT.notFound, `error: no policy ${policy} in ${org}`),
          onSome: (found) => Effect.succeed(found.revision),
        },
      ),
    ),
  );

const policyCommand = Res.group(
  "policy",
  "Manage an organisation's backup policies (org.manage to change them)",
  [
    Res.readCmd(
      "list",
      "List backup policies in an organisation",
      { org: Args.orgFlag },
      (api, { org }) => api.backups.listBackupPolicies({ params: { orgId: org } }),
      policies.list,
    ),
    Command.make(
      "create",
      { org: Args.orgFlag, name: Args.name("Policy name"), tiers, ...destinationFlags },
      ({ org, name, tiers: kept, ...destination }) =>
        Effect.gen(function* () {
          const where = yield* destinationOf(destination);
          const created = yield* Calls.send((api) =>
            api.backups.createBackupPolicy({
              params: { orgId: org },
              payload: {
                name,
                tiers: Option.getOrElse(kept, () => ({})),
                destination: Option.getOrElse(where, () => ({ kind: "local" as const })),
              },
            }),
          );
          yield* policies.one(created);
        }),
    ).pipe(Command.withDescription("Create a backup policy (local unless --s3)")),
    Command.make(
      "update",
      {
        policy: policyId,
        name: Args.name("New policy name").pipe(Flag.optional),
        tiers,
        ...destinationFlags,
        revision: Args.revision,
      },
      ({ policy, name, tiers: kept, revision, ...destination }) =>
        Effect.gen(function* () {
          const where = yield* destinationOf(destination);
          if (Option.isNone(name) && Option.isNone(kept) && Option.isNone(where)) {
            return yield* usage("pass --name, --keep, --local, or --s3 to change");
          }
          const updated = yield* Calls.revise(
            revision,
            (api) =>
              Effect.flatMap(Parents.orgOf(api, policy), (org) => listedRevision(api, org, policy)),
            (api, based) =>
              api.backups.updateBackupPolicy({
                params: { policyId: policy },
                payload: {
                  ...Args.pickSome({ name, tiers: kept, destination: where }),
                  revision: based,
                },
              }),
          );
          yield* policies.one(updated);
        }),
    ).pipe(Command.withDescription("Rename a backup policy, or replace its tiers or destination")),
    Res.deleteCmd(
      "delete",
      "Delete a backup policy; its volumes move to --replacement, or to none",
      {
        policy: policyId,
        replacement: Args.optFlag(
          "replacement",
          Ids.BackupPolicyId,
          "Policy (bpl_...) the volumes using this one move to (default: none)",
        ),
      },
      (api, { policy, replacement }) =>
        api.backups.deleteBackupPolicy({
          params: { policyId: policy },
          query: Args.some("replacement", replacement),
        }),
      ({ policy }) => [`deleted ${policy}`, { policyId: policy }],
    ),
  ],
);

export const backup = Res.group("backup", "Manage volume backups, restores, and backup policies", [
  backupList,
  backupGet,
  backupCreate,
  backupRestore,
  backupDownload,
  backupDelete,
  policyCommand,
]);
