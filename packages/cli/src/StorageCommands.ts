import { Bytes, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Calls from "./ApiCalls.ts";
import type * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";
import { transfers } from "./VolumeTransfers.ts";

const ownerText = (volume: Runtime.Volume) =>
  volume.ownerUid === null || volume.ownerGid === null
    ? "auto"
    : `${volume.ownerUid}:${volume.ownerGid}`;

const volumes = Render.presenter({
  item: Runtime.Volume,
  list: Runtime.VolumeList,
  snapshot: { schema: Runtime.VolumeSnapshot, get: (s) => s.volume },
  items: (l) => l.volumes,
  headers: ["VOLUME", "NAME", "CAP", "OWNER", "MOUNTED BY"],
  row: (v) => [
    v.id,
    v.name,
    Bytes.format(v.capBytes),
    ownerText(v),
    Arr.join(
      Arr.map(v.mounters, (m) => m.unitName),
      ", ",
    ) || "-",
  ],
  fields: (v) => [
    ["id", v.id],
    ["name", v.name],
    ["project", v.projectId],
    ["cap", Bytes.format(v.capBytes)],
    ["owner", ownerText(v)],
    ["quota", Render.orDash(v.allocation?.quota)],
    [
      "backup policy",
      v.backupsSkipped === null
        ? Render.orDash(v.backupPolicyId)
        : { not_needed: "not needed", elsewhere: "backed up elsewhere" }[v.backupsSkipped],
    ],
    ["managed files", v.includeManagedFiles ? "included in backups" : "excluded from backups"],
    [
      "mounted by",
      Arr.join(
        Arr.map(v.mounters, (m) => `${m.unitName} at ${m.target}`),
        ", ",
      ) || "-",
    ],
    ["revision", String(v.revision)],
    ["files", v.incomplete !== undefined ? Runtime.interruptedFiles(v) : "ready"],
  ],
});

const showUsage = Render.answer(Runtime.VolumeUsageSnapshot, ({ usage: used }) => [
  `${Bytes.format(used.bytesUsed)} of ${Bytes.format(used.capBytes)} (${used.inodesUsed} inodes, by ${used.source})`,
]);

const capMiB = Args.count("cap-mib", "Maximum volume size in MiB");

const volumeRevision = (api: Client.V1, { volume }: { readonly volume: Ids.VolumeId }) =>
  Effect.map(api.storage.getVolume({ params: { volumeId: volume } }), (r) => r.volume.revision);

const volumeList = Command.make("list", Args.projectEither, (given) =>
  Effect.flatMap(Args.theProject(given), (projectId) =>
    Calls.read((api) => api.storage.listVolumes({ params: { projectId } }), volumes.list),
  ),
).pipe(Command.withDescription("List volumes in a project"));

const volumeGet = Res.readCmd(
  "get",
  "Show volume size cap, owner, and mounts",
  { volume: Args.volume },
  (api, { volume }) => api.storage.getVolume({ params: { volumeId: volume } }),
  volumes.snapshot,
);

const volumeUsage = Res.readCmd(
  "usage",
  "Show current disk and inode usage for a volume",
  { volume: Args.volume },
  (api, { volume }) => api.storage.getVolumeUsage({ params: { volumeId: volume } }),
  showUsage,
);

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
      ).pipe(Effect.flatMap(volumes.one));
    }),
).pipe(Command.withDescription("Create a persistent volume against the disk budget"));

const volumeCap = Res.revisedCmd(
  "cap",
  "Resize a volume's storage cap",
  { volume: Args.volume, capMiB },
  volumeRevision,
  (api, { volume, capMiB: cap }, revision) =>
    api.storage.updateVolumeCap({
      params: { volumeId: volume },
      payload: { capBytes: cap * Bytes.MiB, revision },
    }),
  volumes.one,
);

const acceptFiles = Command.make(
  "accept-files",
  {
    volume: Args.volume,
    confirm: Args.count("confirm-revision", "Accept the files shown at this volume revision").pipe(
      Flag.optional,
    ),
  },
  ({ volume, confirm }) =>
    Effect.gen(function* () {
      const params = { volumeId: volume };
      if (Option.isNone(confirm)) {
        const { volume: current } = yield* Calls.send((api) =>
          api.storage.previewVolumeFiles({ params }),
        );
        if (current.incomplete === undefined) {
          return yield* usage("This volume has no interrupted write.");
        }
        const count = current.incomplete.files === undefined ? " File count unavailable." : "";
        const names = current.incomplete.starts ?? [];
        const starts =
          names.length > 0
            ? ` Servers that will start: ${names.join(", ")}.`
            : " No servers will start.";
        const release =
          current.incomplete.safety === null
            ? ""
            : " and release the safety backup from protection";
        const confirmWith = Runtime.acceptFilesCommand(current);
        return yield* Render.done(
          `${Runtime.interruptedFiles(current)}${count}${starts} Use these files as they are${release}? To confirm, run ${confirmWith}`,
          { incomplete: current.incomplete, confirmWith },
        );
      }
      return yield* Calls.send((api) =>
        api.storage.acceptVolumeFiles({ params, payload: { revision: confirm.value } }),
      ).pipe(Effect.flatMap(volumes.one));
    }),
).pipe(
  Command.withDescription(
    "Review incomplete files before allowing servers and backups to use them",
  ),
);

const volumeDelete = Res.deleteCmd(
  "delete",
  "Delete an unmounted volume, and its backups if asked to",
  {
    volume: Args.volume,
    deleteBackups: Args.boolFlag(
      "delete-backups",
      "Delete every backup of the volume with it, archives included",
    ),
  },
  (api, { volume, deleteBackups }) =>
    api.storage.deleteVolume({
      params: { volumeId: volume },
      query: deleteBackups ? { deleteBackups } : {},
    }),
  ({ volume }) => [`deleted ${volume}`, { volumeId: volume }],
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

const volumeBackupPolicy = Res.revisedCmd(
  "backup-policy",
  "Set a volume's backup policy and whether backups include managed files",
  { volume: Args.volume, policy: policyChoice, managedFiles },
  volumeRevision,
  (api, { volume, policy, managedFiles }, revision) =>
    api.storage.setVolumeBackupPolicy({
      params: { volumeId: volume },
      payload: {
        ...policy,
        ...Args.some("includeManagedFiles", managedFiles),
        revision,
      },
    }),
  volumes.one,
);

export const volume = Res.group("volume", "Manage persistent project volumes", [
  volumeList,
  volumeGet,
  volumeCreate,
  volumeCap,
  volumeUsage,
  acceptFiles,
  volumeDelete,
  volumeBackupPolicy,
  ...transfers,
]);
