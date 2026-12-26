import { Bytes, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import { transfers } from "./VolumeTransfers.ts";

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
    [
      "backup policy",
      volume.backupsSkipped === null
        ? Render.orDash(volume.backupPolicyId)
        : { not_needed: "not needed", elsewhere: "backed up elsewhere" }[volume.backupsSkipped],
    ],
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

const volumeList = Command.make("list", Args.projectEither, (given) =>
  Effect.flatMap(Args.theProject(given), (projectId) =>
    Calls.read((api) => api.storage.listVolumes({ params: { projectId } }), showVolumes),
  ),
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
  },
  ({ project, name, capMiB: cap, ownerUid, ownerGid }) =>
    Effect.gen(function* () {
      if (Option.isSome(ownerUid) !== Option.isSome(ownerGid)) {
        return yield* usage("pass both --owner-uid and --owner-gid, or neither");
      }
      const owned =
        Option.isSome(ownerUid) && Option.isSome(ownerGid)
          ? { ownerUid: ownerUid.value, ownerGid: ownerGid.value }
          : {};
      return yield* Calls.send((api) =>
        api.storage.createVolume({
          params: { projectId: project },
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
  { volume: Args.volume, capMiB, revision: Args.revision },
  ({ volume, capMiB: cap, revision }) =>
    Calls.revise(
      revision,
      (api) => volumeRevision(api, volume),
      (api, based) =>
        api.storage.updateVolumeCap({
          params: { volumeId: volume },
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
  },
  ({ volume, deleteBackups }) =>
    Calls.send((api) =>
      api.storage.deleteVolume({
        params: { volumeId: volume },
        query: deleteBackups ? { deleteBackups } : {},
      }),
    ).pipe(Effect.andThen(Render.done(`deleted ${volume}`, { volumeId: volume }))),
).pipe(Command.withDescription("Delete an unmounted volume, and its backups if asked to"));

const directoryLines = (found: Runtime.VolumeDirectory) =>
  Render.fields([
    ["volume", found.volumeId],
    ["directory", found.directory],
    ["state", found.state],
    ["files", `${found.files}${found.isComplete ? "" : " or more"}`],
    ["size", `${Bytes.format(found.bytes)}${found.isComplete ? "" : " or more"}`],
    ["newest file", found.newestAt === null ? "-" : DateTime.formatIso(found.newestAt)],
  ]);

const showDirectory = Render.answer(Runtime.VolumeDirectory, directoryLines);

const volumeAcceptDirectory = Command.make(
  "accept-directory",
  {
    volume: Args.volume,
    yes: Flag.Boolean("yes").pipe(
      Flag.withDescription("Accept what is there without asking"),
      Flag.withDefault(false),
    ),
  },
  ({ volume, yes }) =>
    Effect.gen(function* () {
      const params = { volumeId: volume };
      const found = yield* Calls.send((api) => api.storage.getVolumeDirectory({ params }));
      const { identity } = found;
      if (identity === null) {
        return yield* usage(`${found.directory} does not exist. Mount the volume's disk first`);
      }
      if (found.state === "accepted") return yield* showDirectory(found);
      if (!yes) {
        for (const line of directoryLines(found)) yield* Console.error(line);
        const accepted = yield* Prompt.run(
          Prompt.Confirm({ message: "Use this directory as the volume from now on?" }),
        );
        if (!accepted) return yield* usage("nothing was changed");
      }
      const now = yield* Calls.send((api) =>
        api.storage.acceptVolumeDirectory({ params, payload: { identity } }),
      );
      return yield* showDirectory(now);
    }),
).pipe(
  Command.withDescription(
    "Show what is in a volume's directory, then accept it as the volume, after you moved its files to a new disk or when it is empty on purpose. It does not check that the files are complete",
  ),
);

const policyId = Args.orNone(Ids.BackupPolicyId, "<policy>");

const policyChoice = Argument.String("policy").pipe(
  Argument.withDescription(
    "Backup policy ID (bpl_...), 'none' to detach, or 'not-needed' or 'elsewhere' to detach and say why. Node Health does not warn about the last two",
  ),
  Argument.mapEffect((given) => {
    const backupsSkipped: Runtime.BackupsSkipped | null =
      given === "not-needed" ? "not_needed" : given === "elsewhere" ? "elsewhere" : null;
    return Effect.map(
      backupsSkipped === null ? policyId(given) : Effect.succeed(null),
      (backupPolicyId) => ({ backupPolicyId, backupsSkipped }),
    );
  }),
);

const managedFiles = Flag.ChoiceWithValue("managed-files", [
  ["include", true],
  ["exclude", false],
] as const).pipe(
  Flag.withDescription(
    "Include managed files in this volume's backups. They may contain secret values that anyone who downloads a backup can read. Disabling this does not change existing backups. Including them requires secrets.manage on the project.",
  ),
  Flag.optional,
);

const volumeBackupPolicy = Command.make(
  "backup-policy",
  {
    volume: Args.volume,
    policy: policyChoice,
    managedFiles,
    revision: Args.revision,
  },
  ({ volume, policy, managedFiles, revision }) =>
    Calls.revise(
      revision,
      (api) => volumeRevision(api, volume),
      (api, based) =>
        api.storage.setVolumeBackupPolicy({
          params: { volumeId: volume },
          payload: {
            ...policy,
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
    volumeAcceptDirectory,
    volumeBackupPolicy,
    ...transfers,
  ]),
);
