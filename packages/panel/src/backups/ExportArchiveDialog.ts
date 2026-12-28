import { type Backups, Bytes, Ids, Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetOperation } from "../api/sharedQueries.ts";
import { OperationDetail } from "../operations/OperationDetail.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { BackUpVolume, ListProjectBackups } from "./backupsApi.ts";
import { archiveHref, PAUSES } from "./backupWording.ts";

const ExportArchiveMessage = UiSchema.TaggedEnum({
  Opened: {},
  ReadBackups: {},
  ClickedExport: {},
  SucceededExport: { operationId: Ids.OperationId, backupId: Ids.BackupId },
  FailedExport: { problem: Problem },
  ClickedClose: {},
});

const exportOf = (
  backups: ReadonlyArray<Backups.Backup>,
  volumeId: Ids.VolumeId,
): Backups.Backup | null =>
  backups
    .filter(
      ({ kind, state, volume }) =>
        kind === "export" && (state === "done" || state === "running") && volume.id === volumeId,
    )
    .toSorted(
      (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
    )[0] ?? null;

const exporting = (volumeId: Ids.VolumeId) =>
  BackUpVolume.make({ params: { volumeId }, query: { kind: "export" } }).pipe(
    Command.match({
      onSuccess: ({ operationId, backupId }) =>
        ExportArchiveMessage.SucceededExport({ operationId, backupId }),
      onFailure: (error) => ExportArchiveMessage.FailedExport({ problem: problemOf(error) }),
    }),
  );

type BackupsRead = Query.Result<typeof ListProjectBackups>;

/** Opening the dialog starts an export unless the node still keeps one. */
const begin = (backups: BackupsRead, volumeId: Ids.VolumeId) => {
  const listed = retainedQueryValue(backups)?.backups;
  if (listed === undefined) return { waiting: true, starts: false };
  return { waiting: false, starts: exportOf(listed, volumeId) === null };
};

export const ExportArchiveDialog = Html.component({
  name: "ExportArchiveDialog",
  props: Schema.Struct({ open: Schema.Boolean, volume: Runtime.Volume }),
  model: Schema.Struct({
    waiting: Schema.Boolean,
    pending: Schema.Boolean,
    started: Schema.NullOr(Schema.Struct({ operationId: Ids.OperationId, backupId: Ids.BackupId })),
    problem: Schema.NullOr(Problem),
  }),
  message: ExportArchiveMessage,
  events: UiSchema.TaggedEnum({ Closed: {} }),
  queries: {
    operation: {
      query: GetOperation,
      args: ({ model }) =>
        model.started === null ? undefined : { params: { operationId: model.started.operationId } },
    },
    backups: {
      query: ListProjectBackups,
      args: ({ props }) =>
        props.open ? { params: { projectId: props.volume.projectId } } : undefined,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? ExportArchiveMessage.ReadBackups() : undefined,
    },
  },
}).make({
  init: () => ({ waiting: false, pending: false, started: null, problem: null }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? ExportArchiveMessage.Opened() : undefined,
  update: {
    Opened: ($) => {
      const { waiting, starts } = begin($.queries.backups, $.props.volume.id);
      const running = $.model.pending || $.model.started !== null;
      const next = $.evolve({ problem: null, waiting: waiting && !running });
      return starts && !running
        ? next.evolve({ pending: true }).run(exporting($.props.volume.id))
        : next;
    },
    ReadBackups: ($) => {
      const { waiting, starts } = begin($.queries.backups, $.props.volume.id);
      if (!$.model.waiting || waiting) return $.model;
      return starts
        ? $.evolve({ waiting: false, pending: true }).run(exporting($.props.volume.id))
        : $.evolve({ waiting: false });
    },
    ClickedExport: ($) =>
      $.model.pending
        ? $.model
        : $.evolve({ pending: true, started: null, problem: null }).run(
            exporting($.props.volume.id),
          ),
    SucceededExport: ($, started) =>
      $.evolve({
        pending: false,
        started: { operationId: started.operationId, backupId: started.backupId },
      }).send(ToastProvider, notice("info", `Preparing export of ${$.props.volume.name}…`)),
    FailedExport: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClickedClose: ($) => $.emit({ _tag: "Closed" }),
  },
  view: (h, { pending, started, problem }) => {
    const { open, volume } = h.props;
    const kept = exportOf(retainedQueryValue(h.queries.backups)?.backups ?? [], volume.id);
    const ended =
      started === null ? null : (retainedQueryValue(h.queries.operation)?.operation.state ?? null);
    const own = started === null || kept?.id === started.backupId;
    const ready = !pending && own && kept?.state === "done" ? kept : null;
    const failed =
      ready === null &&
      (problem !== null || (ended !== null && ended !== "running" && ended !== "done"));
    return Dialog(h, {
      open,
      title:
        ready === null
          ? failed
            ? `Export of ${volume.name} did not finish`
            : `Exporting ${volume.name}…`
          : `Exported ${volume.name}`,
      ...(failed
        ? {}
        : {
            description:
              ready === null
                ? `Alloco archives ${volume.name} on the node, then offers it as a download. ${PAUSES} You can close this. The export keeps running.`
                : `The archive of ${volume.name} is ready to download. Managed files are left out.`,
          }),
      onClose: ExportArchiveMessage.ClickedClose(),
      body: () => [
        ready !== null
          ? h.dl
              .class("grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm")
              .children(
                h.dt.class("text-muted-foreground").children("Size"),
                h.dd(ready.sizeBytes === null ? "–" : Bytes.format(ready.sizeBytes)),
                h.dt.class("text-muted-foreground").children("Expires"),
                h.dd.children(
                  ready.expiresAt === null
                    ? "–"
                    : RelativeTime(h, { key: "expires", props: { at: ready.expiresAt } }),
                ),
              )
          : h.div.class("flex flex-col gap-3").children(
              problem === null ? null : ProblemBanner(h, { error: problem }),
              started === null
                ? failed
                  ? null
                  : h.p
                      .class("flex items-center gap-2 text-sm text-muted-foreground")
                      .children(Spinner(h), "Archiving…")
                : OperationDetail(h, {
                    key: started.operationId,
                    props: { operationId: started.operationId },
                  }),
            ),
      ],
      footer: (dialog) =>
        ready === null && !failed
          ? [Button(h, { onPress: ExportArchiveMessage.ClickedClose(), children: ["Close"] })]
          : [
              DialogCancel(h, dialog, { label: "Close" }),
              Button(h, {
                variant: ready === null ? "default" : "outline",
                onPress: ExportArchiveMessage.ClickedExport(),
                children: ["Export again"],
              }),
              ready === null
                ? null
                : h.a
                    .class(
                      "touch-target relative inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-transparent bg-primary px-2.5 text-sm font-medium text-primary-foreground focus-ring hover:bg-primary/80 pointer-coarse:h-11",
                    )
                    .attrs({
                      href: archiveHref(ready.id),
                      download: "",
                      "aria-label": `Download the export of ${volume.name}`,
                    })
                    .children(Icon(h, "download"), "Download archive"),
            ],
    });
  },
});
