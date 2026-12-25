import { Runtime } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { CheckAccess } from "../api/sharedQueries.ts";
import { checking } from "../operations/accessChecks.ts";
import { copiedNotice, CopyText } from "../ui/CopyValue.ts";
import { Menu, MenuEntry } from "../ui/Menu.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { backUpChecks, namedGates } from "./backupAccess.ts";
import { BackUpVolume, SetVolumeBackupPolicy } from "./backupsApi.ts";
import { holdsData } from "./backupWording.ts";

const VolumeMenuMessage = UiSchema.TaggedEnum({
  Picked: { value: Schema.String },
  SucceededBackUp: {},
  FailedBackUp: { problem: Problem },
  SucceededManagedFiles: {},
  FailedManagedFiles: { problem: Problem },
  SettledCopy: { copied: Schema.Boolean },
});

const VolumeMenuEvents = UiSchema.TaggedEnum({ Picked: { value: Schema.String } });

const checksOf = (volume: Runtime.Volume) => [
  {
    name: "settings",
    check: { action: "volume.setBackupPolicy", targets: { volume: volume.id } } as const,
  },
  {
    name: "secrets",
    check: {
      action: "secret.reveal",
      targets: { scope: `project:${volume.projectId}` },
    } as const,
  },
  { name: "import", check: { action: "volume.restore", targets: { volume: volume.id } } as const },
  { name: "update", check: { action: "volume.update", targets: { volume: volume.id } } as const },
  ...backUpChecks(volume),
];

const noted = (reason: string | null) => (reason === null ? {} : { note: reason });

export const VolumeMenu = Html.component({
  name: "VolumeMenu",
  props: Schema.Struct({
    volume: Runtime.Volume,
    /** What the list around the volume adds, such as unmounting it. */
    extra: Schema.Array(MenuEntry),
    copiesName: Schema.Boolean,
  }),
  model: Schema.Struct({ busy: Schema.Boolean }),
  message: VolumeMenuMessage,
  events: VolumeMenuEvents,
  queries: {
    access: {
      query: CheckAccess,
      args: ({ props }) => checking(checksOf(props.volume).map(({ check }) => check)),
    },
  },
}).make({
  init: () => ({ busy: false }),
  update: ($, message) => {
    const { volume } = $.props;
    const leaveOut = SetVolumeBackupPolicy.make({
      params: { volumeId: volume.id },
      payload: {
        backupPolicyId: volume.backupPolicyId,
        includeManagedFiles: false,
        revision: volume.revision,
      },
    }).pipe(
      Command.match({
        onSuccess: () => VolumeMenuMessage.SucceededManagedFiles(),
        onFailure: (error) => VolumeMenuMessage.FailedManagedFiles({ problem: problemOf(error) }),
      }),
    );
    return VolumeMenuMessage.match(message, {
      Picked: ({ value }) => {
        if ($.model.busy) return $.model;
        if (value === "copy-name")
          return $.run(
            CopyText.make({ text: Redacted.make(volume.name) }).pipe(
              Command.map((copied) => VolumeMenuMessage.SettledCopy({ copied })),
            ),
          );
        if (value === "managed-files" && volume.includeManagedFiles)
          return $.evolve({ busy: true }).run(leaveOut);
        if (value !== "backup") return $.emit(VolumeMenuEvents.Picked({ value }));
        return $.evolve({ busy: true }).run(
          BackUpVolume.make({ params: { volumeId: volume.id }, query: {} }).pipe(
            Command.match({
              onSuccess: () => VolumeMenuMessage.SucceededBackUp(),
              onFailure: (error) => VolumeMenuMessage.FailedBackUp({ problem: problemOf(error) }),
            }),
          ),
        );
      },
      SucceededBackUp: () =>
        $.evolve({ busy: false }).send(
          ToastProvider,
          notice("success", `Backup of ${volume.name} started`),
        ),
      FailedBackUp: ({ problem }) =>
        $.evolve({ busy: false }).send(
          ToastProvider,
          failureNotice(`Could not back up ${volume.name}`, problem),
        ),
      SucceededManagedFiles: () =>
        $.evolve({ busy: false }).send(ToastProvider, notice("success", "Backup settings saved")),
      FailedManagedFiles: ({ problem }) =>
        $.evolve({ busy: false }).send(
          ToastProvider,
          failureNotice("Could not save the backup settings", problem),
        ),
      SettledCopy: ({ copied }) => $.send(ToastProvider, copiedNotice("Volume name", copied)),
    });
  },
  view: (h, { busy }) => {
    const { volume, extra } = h.props;
    const gate = namedGates(checksOf(volume), h.queries.access);
    const backUp = gate(`back-up:${volume.id}`);
    const importing = gate("import");
    const settings = gate("settings");
    const update = gate("update");
    const include = volume.includeManagedFiles;
    const managed = include || !settings.allowed ? settings : gate("secrets");
    const unused = !holdsData(volume);
    const ownerless = unused && volume.ownerUid === null;
    const exportReason = unused
      ? "No server has used this volume yet, so it is empty."
      : backUp.reason;
    const importReason = ownerless
      ? "This volume has no owner yet. Mount it on a server first."
      : importing.reason;
    const entries: ReadonlyArray<MenuEntry> = [
      ...(h.props.copiesName
        ? [{ value: "copy-name", label: "Copy volume name", icon: "copy" } as const]
        : []),
      {
        value: "backup",
        label: busy ? "Starting backup…" : "Back up now",
        icon: "archive",
        disabled: !backUp.allowed || busy,
        separated: h.props.copiesName,
        ...noted(backUp.reason),
      },
      {
        value: "export",
        label: "Export archive",
        icon: "download",
        disabled: unused || !backUp.allowed,
        ...noted(exportReason),
      },
      {
        value: "import",
        label: "Import archive…",
        icon: "upload",
        disabled: ownerless || !importing.allowed,
        ...noted(importReason),
      },
      {
        value: "managed-files",
        label: include ? "Include managed files in backups" : "Include managed files in backups…",
        ...(include ? { current: true } : { icon: "archive" as const }),
        disabled: !managed.allowed || busy,
        separated: true,
        ...noted(managed.reason),
      },
      {
        value: "resize",
        label: "Change disk limit…",
        icon: "edit",
        disabled: !update.allowed,
        ...noted(update.reason),
      },
      ...extra,
    ];
    return h.span.class("flex items-center gap-1").children(
      h.span
        .class("sr-only")
        .attr("role", "status")
        .children(busy ? `Saving ${volume.name}` : ""),
      Menu(h, {
        key: "menu",
        props: {
          endsRow: true,
          toolbar: true,
          label: `Actions for ${volume.name}`,
          align: "end",
          entries,
        },
        onEmit: { Picked: ({ value }) => VolumeMenuMessage.Picked({ value }) },
        slots: { trigger: [], footer: [] },
      }),
    );
  },
});
