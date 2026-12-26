import type { Runtime } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import type { Gate } from "../account/shared/accessGates.ts";
import { LimitSliders } from "../org/LimitSliders.ts";
import { ceilingIn, freeIn } from "../org/resourceBudget.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Pills } from "../ui/FormRows.ts";
import { Glide } from "../ui/Glide.ts";
import { Icon } from "../ui/Icons.ts";
import type { Problem } from "../ui/problem.ts";
import { ResourceSlider } from "../ui/ResourceSlider.ts";
import { SelectField } from "../ui/SelectField.ts";
import { parseAmount, stopsAround, VOLUME_STOPS } from "../ui/sliderStops.ts";
import { UnitTextField } from "../unit-sections/unitFormFields.ts";
import {
  addMount,
  limitProblems,
  type MountDraft,
  newVolumeNames,
  type ServerDraft,
  type ServerOwner,
  volumeOwnerWarning,
} from "./createServerDraft.ts";
import type { EditServerDraft } from "./serverBasicsStep.ts";
import { addRowRef, removeRowRef } from "./serverRows.ts";
import { StepHeading, StepList } from "./serverStepSection.ts";

export const ServerResourcesStep = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: ServerDraft;
    readonly owner: ServerOwner | null;
    readonly volumes: ReadonlyArray<Runtime.Volume>;
    /** Why the project's volumes could not be read. */
    readonly volumesProblem: Problem | null;
    readonly usage: Runtime.OrganisationUsage | null;
    readonly createVolume: Gate;
    readonly disabled: boolean;
    readonly onEdit: EditServerDraft<M>;
    readonly onRemove: (id: number) => M;
    readonly onRetry: M;
  },
) => {
  const { draft, volumes, usage, disabled, createVolume, onEdit } = options;
  const names = newVolumeNames(draft);
  const free = freeIn(usage, "diskMiB");
  const sizeOf = (mount: MountDraft) =>
    mount.mode === "create" ? (parseAmount(mount.sizeGiB) ?? 0) : 0;
  const total = draft.mounts.reduce((sum, mount) => sum + sizeOf(mount), 0);
  const mayCreate = createVolume.state !== "denied";
  const change = (id: number, fields: Partial<MountDraft>) =>
    onEdit({
      mounts: draft.mounts.map((mount) => (mount.id === id ? { ...mount, ...fields } : mount)),
    });

  const PathField = (mount: MountDraft) =>
    UnitTextField(h, {
      key: "target",
      className: "@sm/form:flex-1",
      label: "Mount path",
      mono: true,
      placeholder: "/data",
      value: mount.target,
      disabled,
      onUpdate: (target) => change(mount.id, { target }),
    });

  const NewVolume = (mount: MountDraft) => {
    const name = names.get(mount.id) ?? "";
    const clashes = volumes.some((volume) => volume.name === name);
    return h.div
      .key("create")
      .class("flex flex-col gap-3")
      .children(
        h.div.class("flex flex-col gap-3 @sm/form:flex-row @sm/form:items-start").children(
          UnitTextField(h, {
            key: "name",
            className: "@sm/form:flex-1",
            label: "Volume name",
            placeholder: "data",
            value: name,
            error: clashes
              ? `${name} already exists. Choose another name or use that volume.`
              : null,
            disabled,
            onUpdate: (typed) => change(mount.id, { name: typed }),
          }),
          PathField(mount),
        ),
        ResourceSlider(h, {
          key: "size",
          label: "Disk limit",
          unit: "GiB",
          stops: stopsAround(VOLUME_STOPS, ceilingIn(usage, "diskMiB"), mount.sizeGiB),
          available: free === null ? null : Math.max(0, free - (total - sizeOf(mount))),
          value: mount.sizeGiB,
          error: null,
          disabled,
          onChange: (sizeGiB) => change(mount.id, { sizeGiB }),
        }),
      );
  };

  const ExistingVolume = (mount: MountDraft) => {
    const picked = volumes.find(({ id }) => id === mount.volumeId);
    const warning = picked === undefined ? null : volumeOwnerWarning(picked, options.owner);
    const taken = new Set(
      draft.mounts
        .filter(({ id, mode }) => id !== mount.id && mode === "existing")
        .map(({ volumeId }) => volumeId),
    );
    return h.div
      .key("existing")
      .class("flex flex-col gap-3 @sm/form:flex-row @sm/form:items-start")
      .children(
        h.div.class("min-w-0 @sm/form:flex-2").children(
          SelectField(h, {
            key: "volume",
            props: {
              labelLook: "plain",
              label: "Volume",
              value: mount.volumeId,
              placeholder:
                volumes.length === 0 ? "This project has no volumes yet" : "Select a volume",
              options: volumes.map((volume) => ({
                value: volume.id,
                label: `${volume.name}${volume.mounters.length > 0 ? " (mounted elsewhere)" : ""}`,
                disabled: taken.has(volume.id),
              })),
              disabled,
              ...(warning === null ? {} : { hint: warning }),
            },
            onEmit: {
              Picked: ({ value }) =>
                change(mount.id, { volumeId: volumes.find(({ id }) => id === value)?.id ?? null }),
            },
          }),
        ),
        PathField(mount),
      );
  };

  const MountRow = (mount: MountDraft) => {
    const target = mount.target.trim();
    return h.li
      .key(`mount-${mount.id}`)
      .class("py-4 first:pt-0 last:pb-0")
      .children(
        Glide(h, {
          content: h.div.class("flex flex-col gap-3"),
          children: [
            h.div.class("flex flex-wrap items-center justify-between gap-2").children(
              Pills(h, {
                key: `mode-${mount.id}`,
                label: "Volume source",
                reveals: true,
                value: mount.mode,
                items: [
                  { value: "create", label: "New volume" },
                  { value: "existing", label: "Use existing" },
                ],
                disabled,
                onPick: (mode) =>
                  change(mount.id, { mode: mode === "create" ? "create" : "existing" }),
              }),
              Button(h, {
                variant: "ghost",
                size: "icon-sm",
                className: "text-muted-foreground",
                label: target === "" ? "Remove mount" : `Remove mount at ${target}`,
                disabled,
                onPress: options.onRemove(mount.id),
                children: [Icon(h, "trash")],
              }).ref(removeRowRef("mounts", mount.id)),
            ),
            mount.mode === "create" ? NewVolume(mount) : ExistingVolume(mount),
            mount.mode === "create" && !mayCreate
              ? h.p
                  .key("refused")
                  .class("text-xs text-destructive")
                  .attr("role", "alert")
                  .children(
                    `${createVolume.reason ?? "You cannot create volumes in this project."} Use an existing volume instead.`,
                  )
              : null,
          ],
        }),
      );
  };

  return h.div.class("grid gap-5 @4xl/form:grid-cols-2 @4xl/form:gap-6").children(
    h.section
      .key("limits")
      .class("flex flex-col gap-3")
      .children(
        h.h3.class("flex min-h-7 items-center text-sm font-medium").children("Limits"),
        LimitSliders(h, {
          usage,
          limits: draft,
          errors: limitProblems(draft),
          disabled,
          onChange: (limits) => onEdit(limits),
        }),
      ),
    h.section
      .key("volumes")
      .class(
        "flex min-w-0 flex-col gap-4 border-t pt-4 @4xl/form:border-t-0 @4xl/form:border-l @4xl/form:pt-0 @4xl/form:pl-6",
      )
      .children(
        h.div.class("").children(
          StepHeading(h, "Volumes", [
            Button(h, {
              size: "sm",
              className: "w-fit",
              disabled: disabled || (!mayCreate && volumes.length === 0),
              reveals: true,
              onPress: onEdit({
                mounts: addMount(draft.mounts, mayCreate ? "create" : "existing"),
              }),
              children: [Icon(h, "plus"), "Mount volume"],
            }).ref(addRowRef("mounts")),
          ]),
          h.p
            .class("text-xs text-muted-foreground")
            .children("Only files on volumes survive a container replacement."),
        ),
        options.volumesProblem === null
          ? null
          : h.div.key("failed").children(
              ProblemBanner(h, {
                title: "Could not load this project's volumes",
                error: options.volumesProblem,
                retry: { onPress: options.onRetry, pending: false },
              }),
            ),
        StepList(h, { label: "Mounts", children: draft.mounts.map(MountRow) }),
      ),
  );
};
