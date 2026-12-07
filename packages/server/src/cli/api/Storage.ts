import { Ids, Runtime } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import { usage } from "./Exit.ts";
import * as Render from "./Render.ts";

const ownerText = (volume: Runtime.Volume) =>
  volume.ownerUid === null || volume.ownerGid === null
    ? "auto"
    : `${volume.ownerUid}:${volume.ownerGid}`;

const showVolumes = Render.answer(Runtime.VolumeList, (list) =>
  Render.table(
    ["VOLUME", "NAME", "CAP", "OWNER", "MOUNTED BY"],
    Arr.map(list.volumes, (volume) => [
      volume.id,
      volume.name,
      Bytes.format(volume.capBytes),
      ownerText(volume),
      Arr.join(
        Arr.map(volume.mounters, (mounter) => mounter.unitName),
        ", ",
      ) || "-",
    ]),
  ),
);

const volumeLines = (volume: Runtime.Volume) =>
  Render.fields([
    ["id", volume.id],
    ["name", volume.name],
    ["project", volume.projectId],
    ["cap", Bytes.format(volume.capBytes)],
    ["owner", ownerText(volume)],
    ["quota", Render.orDash(volume.allocation?.quota)],
    ["backup policy", Render.orDash(volume.backupPolicyId)],
    ["managed files", volume.includeManagedFiles ? "included in backups" : "excluded from backups"],
    [
      "mounted by",
      Arr.join(
        Arr.map(volume.mounters, (mounter) => `${mounter.unitName} at ${mounter.target}`),
        ", ",
      ) || "-",
    ],
    ["revision", String(volume.revision)],
  ]);

const showVolume = Render.answer(Runtime.VolumeSnapshot, (snapshot) =>
  volumeLines(snapshot.volume),
);
const showVolumeChanged = Render.answer(Runtime.Volume, volumeLines);

const showUsage = Render.answer(Runtime.VolumeUsageSnapshot, ({ usage: used }) => [
  `${Bytes.format(used.bytesUsed)} of ${Bytes.format(used.capBytes)} (${used.inodesUsed} inodes, by ${used.source})`,
]);

const capMiB = Args.count("cap-mib", "Maximum volume size in MiB");

const volumeList = Command.make("list", { project: Args.projectFlag }, ({ project }) =>
  Calls.read((api) => api.storage.listVolumes({ params: { projectId: project } }), showVolumes),
).pipe(Command.withDescription("List volumes in a project"));

const volumeGet = Command.make("get", { volume: Args.volume }, ({ volume }) =>
  Calls.read((api) => api.storage.getVolume({ params: { volumeId: volume } }), showVolume),
).pipe(Command.withDescription("Show volume size cap, owner, and mounts"));

const volumeUsage = Command.make("usage", { volume: Args.volume }, ({ volume }) =>
  Calls.read((api) => api.storage.getVolumeUsage({ params: { volumeId: volume } }), showUsage),
).pipe(Command.withDescription("Show current disk and inode usage for a volume"));

const owner = (name: string) =>
  Flag.Int(name).pipe(
    Flag.withDescription(
      `Container ${name === "owner-uid" ? "UID" : "GID"} owning the volume (default: the first server mounting it)`,
    ),
    Flag.optional,
  );

const volumeCreate = Command.make(
  "create",
  {
    project: Args.projectFlag,
    name: Args.name("Volume name"),
    capMiB,
    ownerUid: owner("owner-uid"),
    ownerGid: owner("owner-gid"),
    approval: Calls.approval,
  },
  ({ project, name, capMiB: cap, ownerUid, ownerGid, approval }) =>
    Effect.gen(function* () {
      if (Option.isSome(ownerUid) !== Option.isSome(ownerGid)) {
        return yield* usage("pass both --owner-uid and --owner-gid, or neither");
      }
      const owned =
        Option.isSome(ownerUid) && Option.isSome(ownerGid)
          ? { ownerUid: ownerUid.value, ownerGid: ownerGid.value }
          : {};
      return yield* Calls.send(approval, (api, headers) =>
        api.storage.createVolume({
          params: { projectId: project },
          headers,
          payload: { name, capBytes: cap * Bytes.MiB, ...owned },
        }),
      ).pipe(Effect.flatMap(showVolumeChanged));
    }),
).pipe(Command.withDescription("Create a persistent volume against the disk budget"));

const volumeRevision = (api: Client.V1, volume: Ids.VolumeId) =>
  Effect.map(
    api.storage.getVolume({ params: { volumeId: volume } }),
    (read) => read.volume.revision,
  );

const volumeCap = Command.make(
  "cap",
  { volume: Args.volume, capMiB, revision: Args.revision, approval: Calls.approval },
  ({ volume, capMiB: cap, revision, approval }) =>
    Calls.revise(
      approval,
      revision,
      (api) => volumeRevision(api, volume),
      (api, headers, based) =>
        api.storage.updateVolumeCap({
          params: { volumeId: volume },
          headers,
          payload: { capBytes: cap * Bytes.MiB, revision: based },
        }),
    ).pipe(Effect.flatMap(showVolumeChanged)),
).pipe(Command.withDescription("Resize a volume's storage cap"));

const volumeDelete = Command.make(
  "delete",
  {
    volume: Args.volume,
    deleteBackups: Flag.Boolean("delete-backups").pipe(
      Flag.withDescription("Delete every backup of the volume with it, archives included"),
      Flag.withDefault(false),
    ),
    approval: Calls.approval,
  },
  ({ volume, deleteBackups, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.storage.deleteVolume({
        params: { volumeId: volume },
        query: deleteBackups ? { deleteBackups } : {},
        headers,
      }),
    ).pipe(Effect.andThen(Render.done(`deleted ${volume}`, { volumeId: volume }))),
).pipe(Command.withDescription("Delete an unmounted volume, and its backups if asked to"));

const policyOrNone = Argument.String("policy").pipe(
  Argument.withDescription("Backup policy ID (bpl_...), or 'none' to detach"),
  Argument.mapEffect(Args.orNone(Ids.BackupPolicyId)),
);

const managedFiles = Flag.ChoiceWithValue("managed-files", [
  ["include", true],
  ["exclude", false],
] as const).pipe(
  Flag.withDescription(
    "Include managed files in this volume's backups. They may contain secret values that anyone who downloads a backup can read. Disabling this does not change existing backups. Requires Config write permission on the project.",
  ),
  Flag.optional,
);

const volumeBackupPolicy = Command.make(
  "backup-policy",
  {
    volume: Args.volume,
    policy: policyOrNone,
    managedFiles,
    revision: Args.revision,
    approval: Calls.approval,
  },
  ({ volume, policy, managedFiles, revision, approval }) =>
    Calls.revise(
      approval,
      revision,
      (api) => volumeRevision(api, volume),
      (api, headers, based) =>
        api.storage.setVolumeBackupPolicy({
          params: { volumeId: volume },
          headers,
          payload: {
            backupPolicyId: policy,
            ...Option.match(managedFiles, {
              onNone: () => ({}),
              onSome: (includeManagedFiles) => ({ includeManagedFiles }),
            }),
            revision: based,
          },
        }),
    ).pipe(Effect.flatMap(showVolumeChanged)),
).pipe(
  Command.withDescription("Set a volume's backup policy and whether backups include managed files"),
);

export const volume = Command.make("volume").pipe(
  Command.withDescription("Manage persistent project volumes"),
  Command.withSubcommands([
    volumeList,
    volumeGet,
    volumeCreate,
    volumeCap,
    volumeUsage,
    volumeDelete,
    volumeBackupPolicy,
  ]),
);
