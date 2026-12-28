import { Bytes, Catalog, Ids, Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { ceilingIn, freeIn } from "../org/resourceBudget.ts";
import { saveUnit, savedWords } from "../server/settings/unitEditDialogs.ts";
import { UnitCheckbox, UnitTextField } from "../server/settings/unitFormFields.ts";
import { amountIn } from "../server/settings/unitLimitsDraft.ts";
import {
  mountersWords,
  mountInputs,
  mountPathProblem,
  mountsWithout,
  whenMounted,
} from "../server/settings/unitMounts.ts";
import { wholeIn } from "../server/settings/unitProcessDraft.ts";
import { Advanced } from "../ui/Advanced.ts";
import { Button } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { makeFormDialog } from "../ui/makeFormDialog.ts";
import { ResourceSlider } from "../ui/ResourceSlider.ts";
import { SelectField } from "../ui/SelectField.ts";
import { stopsAround, VOLUME_STOPS } from "../ui/sliderStops.ts";
import { CreateVolume, ResizeVolume } from "./unitVolumesApi.ts";
import { VolumeUsage } from "./VolumeUsage.ts";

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

export const { definition: MountVolumeDialog, Message: MountVolumeDialogMessage } = makeFormDialog({
  name: "MountVolumeDialog",
  subject: MountVolumeSubject,
  draft: MountDraft,
  title: "Mount volume",
  description: ({ unit }) => whenMounted(unit),
  submitLabel: "Save",
  words: { volumeId: "volume", target: "mount path", readOnly: "read-only mode" },
  nameOf: ({ unit }) => unit.name,
  seed: () => ({ volumeId: "", target: "", readOnly: false }),
  blockedBy: (draft, subject) =>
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
  body: (h, { draft, subject, disabled, dialog, patch, onMake }) => {
    const volume = pickedVolume(draft, subject);
    const select = SelectField(h, {
      key: "volume",
      props: {
        labelLook: "plain",
        label: "Volume",
        placeholder: "Choose a volume",
        value: volume?.id ?? "",
        options: subject.available.map(({ id, name, mounters }) => ({
          value: id,
          label: mounters.length === 0 ? name : `${name} (in use)`,
        })),
        disabled,
        ...(volume === undefined ? {} : { hint: mountersWords(volume) }),
      },
      onEmit: { Picked: ({ value: volumeId }) => patch({ volumeId }) },
    });
    return [
      subject.mayCreate
        ? h.div
            .key("volume")
            .class("grid grid-cols-label-value items-start gap-x-2")
            .children(
              select,
              Button(h, {
                size: "sm",
                disabled,
                onPress: onMake,
                className: "mt-6 self-start phone:mt-6.5",
                children: [Icon(h, "plus"), "New"],
              }),
            )
        : select,
      UnitTextField(h, {
        key: "target",
        label: `Mount path in ${subject.unit.name}`,
        mono: true,
        placeholder: "/data",
        value: draft.target,
        error:
          draft.target === ""
            ? null
            : mountPathProblem(draft.target, subject.unit.config?.mounts ?? []),
        disabled,
        decorate: (input) => dialog.initialFocus(input),
        onUpdate: (target) => patch({ target }),
      }),
      UnitCheckbox(h, {
        key: "read-only",
        label: "Mount read-only",
        checked: draft.readOnly,
        disabled,
        onToggle: (readOnly) => patch({ readOnly }),
      }),
    ];
  },
});

const MoveMountSubject = Schema.Struct({ unit: Catalog.Unit, mount: Catalog.UnitMount });

export const { definition: MoveMountDialog } = makeFormDialog({
  name: "MoveMountDialog",
  subject: MoveMountSubject,
  draft: Schema.Struct({ target: Schema.String }),
  title: ({ mount }) => `Change mount path for ${mount.volumeName}`,
  description: ({ unit }) => whenMounted(unit),
  submitLabel: "Save",
  words: { target: "mount path" },
  nameOf: ({ unit }) => unit.name,
  seed: ({ mount }) => ({ target: mount.target }),
  blockedBy: ({ target }, { unit, mount }) =>
    mountPathProblem(target, mountsWithout(unit, mount.volumeId)),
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
  body: (h, { draft, subject: { unit, mount }, disabled, dialog, edit }) => [
    UnitTextField(h, {
      key: "target",
      label: `Mount path in ${unit.name}`,
      mono: true,
      placeholder: "/data",
      hint: `Currently at ${mount.target}. Files are unchanged.`,
      value: draft.target,
      error: mountPathProblem(draft.target, mountsWithout(unit, mount.volumeId)),
      disabled,
      decorate: (input) => dialog.initialFocus(input),
      onUpdate: (target) => edit({ target }),
    }),
  ],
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

export const { definition: MountChangeDialog } = makeFormDialog({
  name: "MountChangeDialog",
  subject: MountChangeSubject,
  draft: Schema.Struct({}),
  title: changeTitle,
  description: (subject) => `${changeWords(subject)} ${whenMounted(subject.unit)}`,
  submitLabel: "Save",
  words: {},
  nameOf: ({ unit }) => unit.name,
  freshen: ({ mount, change }, { unit }) => ({ unit, mount, change }),
  startsReady: () => true,
  seed: () => ({}),
  blockedBy: (_, { unit, mount }) =>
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
  body: () => [],
});

const CreateVolumeSubject = Schema.Struct({
  projectId: Ids.ProjectId,
  name: Schema.String,
  budget: Schema.NullOr(Runtime.OrganisationUsage),
});

const CreateVolumeDraft = Schema.Struct({
  name: Schema.String,
  capGiB: Schema.String,
  uid: Schema.String,
  gid: Schema.String,
});

const ownerProblem = (typed: string, other: string) => {
  if (typed.trim() === "")
    return other.trim() === "" ? null : "Enter both IDs or leave both blank.";
  return wholeIn(typed, 0, MAX_ID) === null ? "Enter a whole number, 0 or higher." : null;
};

export const { definition: CreateVolumeDialog } = makeFormDialog({
  name: "CreateVolumeDialog",
  subject: CreateVolumeSubject,
  draft: CreateVolumeDraft,
  title: "New volume",
  description: "The disk limit counts towards your organisation's disk budget.",
  submitLabel: "Create volume",
  words: { name: "name", capGiB: "disk limit", uid: "owner UID", gid: "owner GID" },
  nameOf: () => "the volume",
  startsReady: ({ name }) => name !== "",
  freshen: (base, { budget }) => ({ ...base, budget }),
  seed: ({ name }) => ({ name, capGiB: "10", uid: "", gid: "" }),
  blockedBy: (draft) =>
    (draft.name.trim() === "" ? "Enter a name." : null) ??
    (capIn(draft.capGiB) === null ? "Enter a number greater than zero." : null) ??
    ownerProblem(draft.uid, draft.gid) ??
    ownerProblem(draft.gid, draft.uid),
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
  body: (h, { draft, subject: { budget }, disabled, dialog, unfolded, patch, toggleAdvanced }) => {
    const uidError = ownerProblem(draft.uid, draft.gid);
    const gidError = ownerProblem(draft.gid, draft.uid);
    return [
      UnitTextField(h, {
        key: "name",
        label: "Name",
        placeholder: "world",
        value: draft.name,
        disabled,
        decorate: (input) => dialog.initialFocus(input),
        onUpdate: (name) => patch({ name }),
      }),
      ResourceSlider(h, {
        key: "cap",
        label: "Disk limit",
        unit: "GiB",
        value: draft.capGiB,
        stops: stopsAround(VOLUME_STOPS, ceilingIn(budget, "diskMiB"), draft.capGiB),
        available: freeIn(budget, "diskMiB", 0),
        error: capIn(draft.capGiB) === null ? "Enter a number greater than zero." : null,
        disabled,
        onChange: (capGiB) => patch({ capGiB }),
      }),
      Advanced(h, {
        key: "owner",
        summary:
          draft.uid.trim() === "" && draft.gid.trim() === ""
            ? "auto (matches first server)"
            : `owner ${draft.uid}:${draft.gid}`,
        open: unfolded,
        onToggle: toggleAdvanced,
        invalid: uidError !== null || gidError !== null,
        children: [
          UnitTextField(h, {
            key: "uid",
            label: "Owner UID",
            hint: "Numeric user ID. Leave both IDs blank to match the first server.",
            placeholder: "Auto",
            type: "number",
            value: draft.uid,
            error: uidError,
            disabled,
            onUpdate: (uid) => patch({ uid }),
          }),
          UnitTextField(h, {
            key: "gid",
            label: "Owner GID",
            placeholder: "Auto",
            type: "number",
            value: draft.gid,
            error: gidError,
            disabled,
            onUpdate: (gid) => patch({ gid }),
          }),
        ],
      }),
    ];
  },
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

export const { definition: ResizeVolumeDialog } = makeFormDialog({
  name: "ResizeVolumeDialog",
  subject: ResizeVolumeSubject,
  draft: Schema.Struct({ capGiB: Schema.String }),
  title: ({ volume }) => `Disk limit for ${volume.name}`,
  description: "Increasing the limit counts towards your organisation's disk budget.",
  submitLabel: "Save limit",
  words: { capGiB: "disk limit" },
  nameOf: ({ volume }) => volume.name,
  seed: ({ volume }) => ({ capGiB: capText(volume.capBytes) }),
  blockedBy: ({ capGiB }, { usage }) => capProblem(capGiB, usage),
  submit: ({ capGiB }, { volume }) =>
    ResizeVolume.make({
      projectId: volume.projectId,
      volumeId: volume.id,
      name: volume.name,
      capBytes: capIn(capGiB) ?? volume.capBytes,
      revision: volume.revision,
    }),
  done: (_, { volume }) => `Disk limit of ${volume.name} changed`,
  body: (h, { draft, subject: { volume, usage, budget }, disabled, edit }) => [
    VolumeUsage(h, {
      volume,
      read: usage === null ? AsyncResult.initial(true) : AsyncResult.success({ usage }),
      onRetry: null,
    }),
    ResourceSlider(h, {
      key: "cap",
      label: "New disk limit",
      unit: "GiB",
      value: draft.capGiB,
      stops: stopsAround(VOLUME_STOPS, ceilingIn(budget, "diskMiB"), draft.capGiB),
      available: freeIn(budget, "diskMiB", volume.capBytes),
      error: capProblem(draft.capGiB, usage),
      disabled,
      onChange: (capGiB) => edit({ capGiB }),
    }),
  ],
});
