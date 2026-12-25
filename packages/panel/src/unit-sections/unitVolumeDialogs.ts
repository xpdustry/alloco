import { Bytes, Catalog, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { ceilingIn, freeIn } from "../org/resourceBudget.ts";
import { stopsAround, VOLUME_STOPS } from "../ui/sliderStops.ts";
import { makeUnitDialog } from "./makeUnitDialog.ts";
import { saveUnit, savedWords } from "./unitEditDialogs.ts";
import { amountIn } from "./unitLimitsDraft.ts";
import {
  mountersWords,
  mountInputs,
  mountPathProblem,
  mountsWithout,
  whenMounted,
} from "./unitMounts.ts";
import { wholeIn } from "./unitProcessDraft.ts";
import { CreateVolume, ResizeVolume } from "./unitVolumesApi.ts";

const MAX_ID = 2_147_483_647;

const capIn = (gib: string) => {
  const amount = amountIn(gib);
  const bytes = amount === null ? 0 : Math.round(amount * Bytes.GiB);
  return bytes === 0 || !Number.isSafeInteger(bytes) ? null : bytes;
};

const capText = (bytes: number) => String(Number((bytes / Bytes.GiB).toFixed(12)));

const MountVolumeSubject = Schema.Struct({
  unit: Catalog.Unit,
  available: Schema.Array(Runtime.Volume),
  mayCreate: Schema.Boolean,
});

const MountDraft = Schema.Struct({
  volumeId: Schema.String,
  target: Schema.String,
  readOnly: Schema.Boolean,
});

const pickedVolume = (
  { volumeId }: typeof MountDraft.Type,
  { available }: typeof MountVolumeSubject.Type,
) => (volumeId === "" ? available[0] : available.find(({ id }) => id === volumeId));

export const { definition: MountVolumeDialog, Message: MountVolumeDialogMessage } = makeUnitDialog({
  name: "MountVolumeDialog",
  subject: MountVolumeSubject,
  draft: MountDraft,
  title: () => "Mount volume",
  description: ({ unit }) => whenMounted(unit),
  submitLabel: "Save",
  words: { volumeId: "volume", target: "mount path", readOnly: "read-only mode" },
  nameOf: ({ unit }) => unit.name,
  revisionOf: ({ unit }) => unit.revision,
  freshen: ({ unit }, latest) => ({ ...latest, unit }),
  draftOf: () => ({ volumeId: "", target: "", readOnly: false }),
  fields: (draft, subject) => {
    const volume = pickedVolume(draft, subject);
    return [
      {
        kind: "select",
        key: "volume",
        label: "Volume",
        placeholder: "Choose a volume",
        value: volume?.id ?? "",
        options: subject.available.map(({ id, name, mounters }) => ({
          value: id,
          label: mounters.length === 0 ? name : `${name} (in use)`,
        })),
        ...(subject.mayCreate ? { make: "New" } : {}),
        ...(volume === undefined ? {} : { hint: mountersWords(volume) }),
        set: (volumeId) => ({ ...draft, volumeId }),
      },
      {
        kind: "text",
        key: "target",
        label: `Mount path in ${subject.unit.name}`,
        mono: true,
        placeholder: "/data",
        value: draft.target,
        error:
          draft.target === ""
            ? null
            : mountPathProblem(draft.target, subject.unit.config?.mounts ?? []),
        set: (target) => ({ ...draft, target }),
      },
      {
        kind: "check",
        key: "read-only",
        label: "Mount read-only",
        checked: draft.readOnly,
        set: (readOnly) => ({ ...draft, readOnly }),
      },
    ];
  },
  problemIn: (draft, subject) =>
    pickedVolume(draft, subject) === undefined
      ? "Choose a volume."
      : mountPathProblem(draft.target, subject.unit.config?.mounts ?? []),
  submit: (draft, subject, step) => {
    const { unit } = subject;
    const volume = pickedVolume(draft, subject);
    const added = volume === undefined ? [] : [{ ...draft, volumeId: volume.id }];
    return saveUnit(
      unit,
      { mounts: mountInputs([...(unit.config?.mounts ?? []), ...added]) },
      step,
    );
  },
  done: (_, { unit }, step) => savedWords(unit, step),
});

const MoveMountSubject = Schema.Struct({ unit: Catalog.Unit, mount: Catalog.UnitMount });

export const { definition: MoveMountDialog } = makeUnitDialog({
  name: "MoveMountDialog",
  subject: MoveMountSubject,
  draft: Schema.Struct({ target: Schema.String }),
  title: ({ mount }) => `Change mount path for ${mount.volumeName}`,
  description: ({ unit }) => whenMounted(unit),
  submitLabel: "Save",
  words: { target: "mount path" },
  nameOf: ({ unit }) => unit.name,
  revisionOf: ({ unit }) => unit.revision,
  draftOf: ({ mount }) => ({ target: mount.target }),
  fields: (draft, { unit, mount }) => [
    {
      kind: "text",
      key: "target",
      label: `Mount path in ${unit.name}`,
      mono: true,
      placeholder: "/data",
      hint: `Currently at ${mount.target}. Files are unchanged.`,
      value: draft.target,
      error: mountPathProblem(draft.target, mountsWithout(unit, mount.volumeId)),
      set: (target) => ({ target }),
    },
  ],
  submit: ({ target }, { unit, mount: { volumeId } }, step) =>
    saveUnit(
      unit,
      {
        mounts: mountInputs(
          (unit.config?.mounts ?? []).map((mount) =>
            mount.volumeId === volumeId ? { ...mount, target } : mount,
          ),
        ),
      },
      step,
    ),
  done: (_, { unit }, step) => savedWords(unit, step),
});

const MountChangeSubject = Schema.Struct({
  unit: Catalog.Unit,
  mount: Catalog.UnitMount,
  change: Schema.Literals(["read-only", "unmount"]),
});
type MountChangeSubject = typeof MountChangeSubject.Type;

const changeTitle = ({ mount, change }: MountChangeSubject) => {
  if (change === "unmount") return `Unmount ${mount.volumeName}`;
  return `Make ${mount.volumeName} ${mount.readOnly ? "writable" : "read-only"}`;
};

const changeWords = ({ unit, mount, change }: MountChangeSubject) => {
  if (change === "unmount")
    return `Disconnects the volume from ${unit.name}. Files are unchanged. You can mount it again.`;
  return mount.readOnly
    ? `${unit.name} can read and write files.`
    : `${unit.name} can read files, but cannot change them.`;
};

export const { definition: MountChangeDialog } = makeUnitDialog({
  name: "MountChangeDialog",
  subject: MountChangeSubject,
  draft: Schema.Struct({}),
  title: changeTitle,
  description: (subject) => `${changeWords(subject)} ${whenMounted(subject.unit)}`,
  submitLabel: "Save",
  words: {},
  nameOf: ({ unit }) => unit.name,
  revisionOf: ({ unit }) => unit.revision,
  freshen: ({ mount, change }, { unit }) => ({ unit, mount, change }),
  startsReady: () => true,
  draftOf: () => ({}),
  fields: () => [],
  problemIn: (_, { unit, mount }) =>
    unit.config?.mounts?.some(({ volumeId }) => volumeId === mount.volumeId) === true
      ? null
      : `${unit.name} no longer mounts it.`,
  submit: (_, { unit, mount: { volumeId, readOnly }, change }, step) =>
    saveUnit(
      unit,
      {
        mounts: mountInputs(
          change === "unmount"
            ? mountsWithout(unit, volumeId)
            : (unit.config?.mounts ?? []).map((mount) =>
                mount.volumeId === volumeId ? { ...mount, readOnly: !readOnly } : mount,
              ),
        ),
      },
      step,
    ),
  done: (_, { unit }, step) => savedWords(unit, step),
});

const CreateVolumeSubject = Schema.Struct({
  projectId: Ids.ProjectId,
  name: Schema.String,
  budget: Schema.NullOr(Runtime.OrganisationUsage),
});

const diskSlider = (
  budget: Runtime.OrganisationUsage | null,
  label: string,
  value: string,
  ownBytes = 0,
) => ({
  kind: "slider" as const,
  key: "cap",
  label,
  unit: "GiB",
  value,
  stops: stopsAround(VOLUME_STOPS, ceilingIn(budget, "diskMiB"), value),
  available: freeIn(budget, "diskMiB", ownBytes),
});

const CreateVolumeDraft = Schema.Struct({
  name: Schema.String,
  capGiB: Schema.String,
  uid: Schema.String,
  gid: Schema.String,
});
type CreateVolumeDraft = typeof CreateVolumeDraft.Type;

const ownerProblem = (typed: string, other: string) => {
  if (typed.trim() === "")
    return other.trim() === "" ? null : "Enter both IDs or leave both blank.";
  return wholeIn(typed, 0, MAX_ID) === null ? "Enter a whole number, 0 or higher." : null;
};

export const { definition: CreateVolumeDialog } = makeUnitDialog({
  name: "CreateVolumeDialog",
  subject: CreateVolumeSubject,
  draft: CreateVolumeDraft,
  title: () => "New volume",
  description: () => "The disk limit counts towards your organisation's disk budget.",
  submitLabel: "Create volume",
  words: { name: "name", capGiB: "disk limit", uid: "owner UID", gid: "owner GID" },
  nameOf: () => "the volume",
  revisionOf: () => null,
  startsReady: ({ name }) => name !== "",
  freshen: (base, { budget }) => ({ ...base, budget }),
  draftOf: ({ name }) => ({ name, capGiB: "10", uid: "", gid: "" }),
  fields: (draft, { budget }) => [
    {
      kind: "text",
      key: "name",
      label: "Name",
      placeholder: "world",
      value: draft.name,
      set: (name) => ({ ...draft, name }),
    },
    {
      ...diskSlider(budget, "Disk limit", draft.capGiB),
      error: capIn(draft.capGiB) === null ? "Enter a number greater than zero." : null,
      set: (capGiB: string) => ({ ...draft, capGiB }),
    },
    {
      kind: "advanced",
      key: "owner",
      summary:
        draft.uid.trim() === "" && draft.gid.trim() === ""
          ? "auto (matches first server)"
          : `owner ${draft.uid}:${draft.gid}`,
      fields: [
        {
          kind: "text",
          key: "uid",
          label: "Owner UID",
          hint: "Numeric user ID. Leave both IDs blank to match the first server.",
          placeholder: "Auto",
          whole: true,
          value: draft.uid,
          error: ownerProblem(draft.uid, draft.gid),
          set: (uid) => ({ ...draft, uid }),
        },
        {
          kind: "text",
          key: "gid",
          label: "Owner GID",
          placeholder: "Auto",
          whole: true,
          value: draft.gid,
          error: ownerProblem(draft.gid, draft.uid),
          set: (gid) => ({ ...draft, gid }),
        },
      ],
    },
  ],
  problemIn: ({ name }) => (name.trim() === "" ? "Enter a name." : null),
  submit: (draft, { projectId }) => {
    const ownerUid = wholeIn(draft.uid, 0, MAX_ID);
    const ownerGid = wholeIn(draft.gid, 0, MAX_ID);
    return CreateVolume.make({
      projectId,
      volume: {
        name: draft.name.trim(),
        capBytes: capIn(draft.capGiB) ?? Bytes.GiB,
        ...(ownerUid === null || ownerGid === null ? {} : { ownerUid, ownerGid }),
      },
    });
  },
  done: ({ name }) => `${name.trim()} created`,
});

const ResizeVolumeSubject = Schema.Struct({
  volume: Runtime.Volume,
  usage: Schema.NullOr(Runtime.VolumeUsage),
  budget: Schema.NullOr(Runtime.OrganisationUsage),
});

const capProblem = (gib: string, usage: Runtime.VolumeUsage | null) => {
  const capBytes = capIn(gib);
  if (capBytes === null) return "Enter a number greater than zero.";
  if (usage === null || usage.unmeasured !== undefined) return null;
  if (capBytes < usage.bytesUsed)
    return `This volume uses ${Bytes.format(usage.bytesUsed)}. The limit cannot be lower.`;
  const entries = Bytes.inodeCapOf(capBytes);
  return usage.inodesUsed > entries
    ? `This volume has ${usage.inodesUsed.toLocaleString("en")} files and directories. The new limit allows ${entries.toLocaleString("en")}.`
    : null;
};

export const { definition: ResizeVolumeDialog } = makeUnitDialog({
  name: "ResizeVolumeDialog",
  subject: ResizeVolumeSubject,
  draft: Schema.Struct({ capGiB: Schema.String }),
  title: ({ volume }) => `Disk limit for ${volume.name}`,
  description: () => "Increasing the limit counts towards your organisation's disk budget.",
  submitLabel: "Save limit",
  words: { capGiB: "disk limit" },
  nameOf: ({ volume }) => volume.name,
  revisionOf: ({ volume }) => volume.revision,
  freshen: ({ volume }, { usage, budget }) => ({ volume, usage, budget }),
  draftOf: ({ volume }) => ({ capGiB: capText(volume.capBytes) }),
  fields: (draft, { volume, usage, budget }) => [
    { kind: "disk", key: "usage", volume, usage },
    {
      ...diskSlider(budget, "New disk limit", draft.capGiB, volume.capBytes),
      error: capProblem(draft.capGiB, usage),
      set: (capGiB: string) => ({ capGiB }),
    },
  ],
  submit: ({ capGiB }, { volume }) =>
    ResizeVolume.make({
      projectId: volume.projectId,
      volumeId: volume.id,
      name: volume.name,
      capBytes: capIn(capGiB) ?? volume.capBytes,
      revision: volume.revision,
    }),
  done: (_, { volume }) => `Disk limit of ${volume.name} changed`,
});
