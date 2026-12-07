import { Api, Backups, Ids } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import { EXIT, stop, usage } from "./Exit.ts";
import * as Input from "./Input.ts";
import { showAccepted } from "./Operations.ts";
import * as Render from "./Render.ts";

const sizeText = (bytes: number | null) => (bytes === null ? "-" : Bytes.format(bytes));

const showBackups = Render.answer(Backups.BackupList, (list) =>
  Render.table(
    ["BACKUP", "KIND", "STATE", "VOLUME", "SIZE", "MANAGED FILES", "CREATED"],
    Arr.map(list.backups, (backup) => [
      backup.id,
      backup.kind,
      backup.state,
      backup.volume.name,
      sizeText(backup.sizeBytes),
      backup.includesManagedFiles ? "included" : "-",
      Render.when(backup.createdAt),
    ]),
  ),
);

const destinationText = (destination: Backups.BackupDestination) =>
  destination.kind === "local"
    ? "local"
    : `s3://${destination.bucket}/${destination.prefix} (${destination.region}, ${destination.integrationId})`;

const showBackup = Render.answer(Backups.BackupSnapshot, ({ backup }) =>
  Render.fields([
    ["id", backup.id],
    ["project", backup.projectId],
    ["volume", `${backup.volume.name} (${backup.volume.id})`],
    ["kind", backup.kind],
    ["state", backup.state],
    ["policy", Render.orDash(backup.policyId)],
    ["destination", destinationText(backup.destination)],
    ["size", sizeText(backup.sizeBytes)],
    ["sha-256", Render.orDash(backup.sha256)],
    ["managed files", backup.includesManagedFiles ? "included" : "excluded"],
    ["created", Render.when(backup.createdAt)],
    ["finished", Render.when(backup.finishedAt)],
  ]),
);

const backupId = Args.argument("backup", Ids.BackupId, "Backup ID (bak_...)");

const backupList = Command.make("list", { project: Args.projectFlag }, ({ project }) =>
  Calls.read((api) => api.backups.listBackups({ params: { projectId: project } }), showBackups),
).pipe(Command.withDescription("List volume backups in a project"));

const backupGet = Command.make("get", { backup: backupId }, ({ backup }) =>
  Calls.read((api) => api.backups.getBackup({ params: { backupId: backup } }), showBackup),
).pipe(Command.withDescription("Show a backup's state, size, checksum, and destination"));

const backupCreate = Command.make(
  "create",
  { volume: Args.volume, approval: Calls.approval },
  ({ volume, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.backups.backUpVolume({ params: { volumeId: volume }, headers }),
    ).pipe(Effect.flatMap(showAccepted)),
).pipe(Command.withDescription("Start an immediate volume backup"));

const backupDelete = Command.make(
  "delete",
  { backup: backupId, approval: Calls.approval },
  ({ backup, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.backups.deleteBackup({ params: { backupId: backup }, headers }),
    ).pipe(Effect.andThen(Render.done(`deleted ${backup}`, { backupId: backup }))),
).pipe(Command.withDescription("Delete a volume backup"));

const backupRestore = Command.make(
  "restore",
  {
    backup: backupId,
    into: Args.flag(
      "into",
      Ids.VolumeId,
      "Volume (vol_...) of the backup's project to restore into (default: the backed-up volume)",
    ).pipe(Flag.optional),
    keepStopped: Flag.Boolean("keep-stopped").pipe(
      Flag.withDescription("Leave the servers mounting the volume stopped afterwards"),
      Flag.withDefault(false),
    ),
    approval: Calls.approval,
  },
  ({ backup, into, keepStopped, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.backups.restoreBackup({
        params: { backupId: backup },
        headers,
        payload: { ...Args.some("volumeId", into), ...(keepStopped ? { keepStopped } : {}) },
      }),
    ).pipe(Effect.flatMap(showAccepted)),
).pipe(
  Command.withDescription(
    "Restore a backup: stops the servers mounting the volume, takes a safety backup, and starts them again",
  ),
);

const decodeDownload = HttpApiClient.decodeResponse(Api, {
  group: "backups",
  endpoint: "downloadBackup",
});

const archiveSink = (out: string) =>
  out === Input.STDIN
    ? Effect.map(Stdio.Stdio, (stdio) => stdio.stdout({ endOnDone: false }))
    : Effect.map(FileSystem.FileSystem, (fs) => fs.sink(out));

/** Streams the archive to `out` (`-` for stdout) chunk by chunk, never holding all of it. */
const download = Effect.fn("Backups.download")(function* (backup: Ids.BackupId, out: string) {
  const api = yield* Client.connect;
  const response = yield* Calls.call(
    api.backups.downloadBackup({ params: { backupId: backup }, responseMode: "response-only" }),
  );
  if (response.status < 200 || response.status >= 300) {
    yield* Calls.call(decodeDownload(response));
    return yield* stop(EXIT.failed, `error: node answered HTTP ${response.status}`);
  }
  const written = yield* Ref.make(0);
  const sink = yield* archiveSink(out);
  yield* response.stream.pipe(
    Stream.tap((chunk) => Ref.update(written, (total) => total + chunk.length)),
    Stream.run(sink),
    Effect.catch((error) =>
      Effect.andThen(
        out === Input.STDIN
          ? Effect.void
          : Effect.ignore(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(out))),
        stop(EXIT.failed, `error: download of ${backup} failed: ${error.message}`),
      ),
    ),
  );
  if (out === Input.STDIN) return;
  const bytes = yield* Ref.get(written);
  yield* Render.done(`wrote ${Bytes.format(bytes)} to ${out}`, {
    backupId: backup,
    path: out,
    bytes,
  });
});

const backupDownload = Command.make(
  "download",
  {
    backup: backupId,
    out: Flag.String("out").pipe(
      Flag.withMetavar("FILE"),
      Flag.withDescription("Where to write the tar archive; - writes it to stdout"),
    ),
  },
  ({ backup, out }) => download(backup, out),
).pipe(Command.withDescription("Download a finished backup's tar archive"));

const tierText = (tiers: Backups.BackupTiers) =>
  Arr.join(
    Arr.map(Object.entries(tiers), ([tier, kept]) => `${kept} ${tier}`),
    ", ",
  ) || "-";

const policyRow = (policy: Backups.BackupPolicy) => [
  policy.id,
  policy.name,
  tierText(policy.tiers),
  destinationText(policy.destination),
];

const POLICY_HEADERS = ["POLICY", "NAME", "KEEPS", "DESTINATION"];

const showPolicies = Render.answer(Backups.BackupPolicyList, (list) =>
  Render.table(POLICY_HEADERS, Arr.map(list.policies, policyRow)),
);
const showPolicy = Render.answer(Backups.BackupPolicy, (policy) =>
  Render.table(POLICY_HEADERS, [policyRow(policy)]),
);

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
  local: Flag.Boolean("local").pipe(
    Flag.withDescription("Keep backups in the node's own backup directory"),
    Flag.withDefault(false),
  ),
  s3: Args.flag(
    "s3",
    Ids.IntegrationId,
    "Keep backups in a bucket through this S3 integration",
  ).pipe(Flag.optional),
  bucket: Args.flag("bucket", S3.fields.bucket, "S3 bucket name").pipe(Flag.optional),
  region: Args.flag("region", S3.fields.region, "S3 region").pipe(Flag.optional),
  prefix: Args.flag(
    "prefix",
    S3.fields.prefix,
    "Key prefix inside the bucket (default: none)",
  ).pipe(Flag.optional),
  addressing: Flag.Literals("addressing", S3.fields.addressing.literals).pipe(
    Flag.withDescription("S3 URL style (default: path)"),
    Flag.optional,
  ),
};

type DestinationFlags = Command.Command.Config.Infer<typeof destinationFlags>;

/** The destination the flags name, if any. */
const destinationOf = Effect.fn("Backups.destinationOf")(function* (given: DestinationFlags) {
  const detailed =
    Option.isSome(given.bucket) ||
    Option.isSome(given.region) ||
    Option.isSome(given.prefix) ||
    Option.isSome(given.addressing);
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
    addressing: Option.getOrElse(given.addressing, () => "path" as const),
  });
});

const policyList = Command.make("list", { org: Args.orgFlag }, ({ org }) =>
  Calls.read((api) => api.backups.listBackupPolicies({ params: { orgId: org } }), showPolicies),
).pipe(Command.withDescription("List backup policies in an organisation"));

const policyCreate = Command.make(
  "create",
  {
    org: Args.orgFlag,
    name: Args.name("Policy name"),
    tiers,
    ...destinationFlags,
    approval: Calls.approval,
  },
  ({ org, name, tiers: kept, approval, ...destination }) =>
    Effect.gen(function* () {
      const where = yield* destinationOf(destination);
      const created = yield* Calls.send(approval, (api, headers) =>
        api.backups.createBackupPolicy({
          params: { orgId: org },
          headers,
          payload: {
            name,
            tiers: Option.getOrElse(kept, () => ({})),
            destination: Option.getOrElse(where, () => ({ kind: "local" as const })),
          },
        }),
      );
      yield* showPolicy(created);
    }),
).pipe(Command.withDescription("Create a backup policy (local unless --s3)"));

const policyUpdate = Command.make(
  "update",
  {
    policy: policyId,
    org: Args.flag(
      "org",
      Ids.OrgId,
      "The policy's organisation (org_...), to read its revision when --revision is not given",
    ).pipe(Flag.optional),
    name: Args.name("New policy name").pipe(Flag.optional),
    tiers,
    ...destinationFlags,
    revision: Args.revision,
    approval: Calls.approval,
  },
  ({ policy, org, name, tiers: kept, revision, approval, ...destination }) =>
    Effect.gen(function* () {
      const where = yield* destinationOf(destination);
      if (Option.isNone(name) && Option.isNone(kept) && Option.isNone(where)) {
        return yield* usage("pass --name, --keep, --local, or --s3 to change");
      }
      const updated = yield* Calls.revise(
        approval,
        revision,
        (api) => policyRevision(api, org, policy),
        (api, headers, based) =>
          api.backups.updateBackupPolicy({
            params: { policyId: policy },
            headers,
            payload: {
              ...Args.some("name", name),
              ...Args.some("tiers", kept),
              ...Args.some("destination", where),
              revision: based,
            },
          }),
      );
      yield* showPolicy(updated);
    }),
).pipe(Command.withDescription("Rename a backup policy, or replace its tiers or destination"));

const policyRevision = (
  api: Client.V1,
  org: Option.Option<Ids.OrgId>,
  policy: Ids.BackupPolicyId,
) =>
  Option.match(org, {
    onNone: () => usage("pass --revision, or --org to read the policy's revision"),
    onSome: (orgId) => listedRevision(api, orgId, policy),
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

const policyDelete = Command.make(
  "delete",
  {
    policy: policyId,
    replacement: Args.flag(
      "replacement",
      Ids.BackupPolicyId,
      "Policy (bpl_...) the volumes using this one move to (default: none)",
    ).pipe(Flag.optional),
    approval: Calls.approval,
  },
  ({ policy, replacement, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.backups.deleteBackupPolicy({
        params: { policyId: policy },
        query: Args.some("replacement", replacement),
        headers,
      }),
    ).pipe(Effect.andThen(Render.done(`deleted ${policy}`, { policyId: policy }))),
).pipe(
  Command.withDescription("Delete a backup policy; its volumes move to --replacement, or to none"),
);

const policyCommand = Command.make("policy").pipe(
  Command.withDescription("Manage an organisation's backup policies"),
  Command.withSubcommands([policyList, policyCreate, policyUpdate, policyDelete]),
);

export const backup = Command.make("backup").pipe(
  Command.withDescription("Manage volume backups, restores, and backup policies"),
  Command.withSubcommands([
    backupList,
    backupGet,
    backupCreate,
    backupRestore,
    backupDownload,
    backupDelete,
    policyCommand,
  ]),
);
