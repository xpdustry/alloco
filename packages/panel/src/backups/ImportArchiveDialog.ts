import { Bytes, Ids, Retention, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetOperation } from "../api/sharedQueries.ts";
import { CheckField } from "../operations/CheckField.ts";
import { OperationDetail, OperationProgressBar } from "../operations/OperationDetail.ts";
import { Button } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";
import { ArchivePicker } from "./ArchivePicker.ts";
import { ChooseArchive, ChosenArchive, UploadArchive, UploadStep } from "./archiveUpload.ts";
import { RestoreProblem } from "./BackupFormField.ts";
import { RestoreBackup } from "./backupsApi.ts";
import { holdsData, listed, importHint, serversOf, uploadRefusal } from "./backupWording.ts";

const Phase = Schema.Literals(["idle", "uploading", "storing", "lost", "stored", "importing"]);
type Phase = typeof Phase.Type;

const ImportArchiveMessage = UiSchema.TaggedEnum({
  Opened: {},
  PickedFile: { file: Schema.instanceOf(File) },
  RejectedFile: { rejection: Schema.String },
  ChoseArchive: { archive: ChosenArchive },
  ToggledRestart: { startAgain: Schema.Boolean },
  ClickedClear: {},
  ClickedImport: {},
  ProgressedUpload: { step: UploadStep },
  FailedUpload: { problem: Problem },
  ClickedCancelUpload: {},
  ClickedTryAgain: {},
  SucceededImport: { operationId: Ids.OperationId },
  FailedImport: { problem: Problem },
  ClickedClose: {},
});

const FRESH = {
  archive: null,
  rejection: null,
  startAgain: true,
  phase: "idle" as const,
  sent: 0,
  backupId: null,
  operationId: null,
  problem: null,
};

const restoring = (backupId: Ids.BackupId, startAgain: boolean) =>
  RestoreBackup.make({ params: { backupId }, payload: { keepStopped: !startAgain } }).pipe(
    Command.match({
      onSuccess: ({ operationId }) => ImportArchiveMessage.SucceededImport({ operationId }),
      onFailure: (error) => ImportArchiveMessage.FailedImport({ problem: problemOf(error) }),
    }),
  );

const titleOf = (
  name: string,
  phase: Phase,
  problem: Problem | null,
  state: Runtime.Operation["state"] | null,
) => {
  switch (phase) {
    case "idle":
      return `Import into ${name}?`;
    case "uploading":
    case "storing":
      return `Uploading to ${name}…`;
    case "lost":
      return `Upload to ${name} may have finished`;
    case "stored":
      if (problem === null) return `Starting import into ${name}…`;
      return problem.unconfirmed === true
        ? `Import into ${name} may have started`
        : `Import into ${name} did not start`;
    case "importing":
      if (state === "done") return `Imported into ${name}`;
      return state === null || state === "running"
        ? `Importing into ${name}…`
        : `Import into ${name} did not finish`;
  }
};

const KEPT = `Alloco keeps the archive for ${Retention.UPLOAD_KEPT_HOURS} hours. It is listed as Uploaded in the project's backups.`;

export const ImportArchiveDialog = Html.component({
  name: "ImportArchiveDialog",
  props: Schema.Struct({ open: Schema.Boolean, volume: Runtime.Volume }),
  model: Schema.Struct({
    archive: Schema.NullOr(ChosenArchive),
    rejection: Schema.NullOr(Schema.String),
    startAgain: Schema.Boolean,
    phase: Phase,
    sent: Schema.Finite,
    backupId: Schema.NullOr(Ids.BackupId),
    operationId: Schema.NullOr(Ids.OperationId),
    problem: Schema.NullOr(Problem),
  }),
  message: ImportArchiveMessage,
  events: UiSchema.TaggedEnum({ Closed: {} }),
  queries: {
    operation: {
      query: GetOperation,
      args: ({ model }) =>
        model.operationId === null ? undefined : { params: { operationId: model.operationId } },
    },
  },
}).make({
  init: () => FRESH,
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? ImportArchiveMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set(FRESH),
    PickedFile: ($, { file }) =>
      $.model.phase === "idle"
        ? $.evolve({ problem: null, rejection: null }).run(
            ChooseArchive.make({ volumeId: $.props.volume.id, file }).pipe(
              Command.map((archive) => ImportArchiveMessage.ChoseArchive({ archive })),
            ),
          )
        : $.model,
    RejectedFile: ($, { rejection }) => $.evolve({ rejection }),
    ChoseArchive: ($, { archive }) => $.evolve({ archive }),
    ToggledRestart: ($, { startAgain }) => $.evolve({ startAgain }),
    ClickedClear: ($) =>
      $.model.phase === "idle" ? $.evolve({ archive: null, rejection: null }) : $.model,
    ClickedImport: ($) =>
      $.model.phase === "idle" && $.model.archive !== null
        ? $.evolve({ phase: "uploading", sent: 0, problem: null }).run(
            UploadArchive.make({ volumeId: $.props.volume.id }).pipe(
              Command.match({
                onSuccess: (step) => ImportArchiveMessage.ProgressedUpload({ step }),
                onFailure: (problem) => ImportArchiveMessage.FailedUpload({ problem }),
              }),
            ),
          )
        : $.model,
    ProgressedUpload: ($, { step }) =>
      UploadStep.match(step, {
        Sending: ({ bytes }) => $.evolve({ sent: bytes }),
        Sent: () => $.evolve({ phase: "storing", sent: $.model.archive?.size ?? 0 }),
        Stored: ({ backupId }) =>
          $.evolve({ phase: "stored", backupId }).run(restoring(backupId, $.model.startAgain)),
      }),
    FailedUpload: ($, { problem }) =>
      $.model.phase === "storing" && problem.status === null
        ? $.evolve({ phase: "lost" })
        : $.evolve({ phase: "idle", sent: 0, problem }),
    ClickedCancelUpload: ($) =>
      $.model.phase === "uploading"
        ? $.evolve({ phase: "idle", sent: 0 }).run(Command.interrupt(UploadArchive))
        : $.model,
    ClickedTryAgain: ($) =>
      $.model.backupId === null || $.model.problem === null
        ? $.model
        : $.evolve({ problem: null }).run(restoring($.model.backupId, $.model.startAgain)),
    SucceededImport: ($, { operationId }) =>
      $.evolve({ phase: "importing", operationId }).send(
        ToastProvider,
        notice("success", "Import started"),
      ),
    FailedImport: ($, { problem }) => $.evolve({ problem }),
    ClickedClose: ($) => $.emit({ _tag: "Closed" }),
  },
  view: (h, model) => {
    const { volume, open } = h.props;
    const { archive, phase, problem, operationId } = model;
    const servers = serversOf(volume);
    const refusal = archive === null ? null : uploadRefusal(volume, archive);
    const refused = phase === "stored" && problem !== null;
    const unknown = refused && problem.unconfirmed === true;
    const sending = phase === "uploading" || phase === "storing";
    const locked = phase !== "idle";
    return h.div.class("contents").children(
      UnsavedGuard(h, {
        key: "guard",
        props: { unsaved: sending ? `The upload to ${volume.name}` : null, saving: sending },
      }),
      Dialog(h, {
        key: "import",
        open,
        dismissible: phase === "idle" || phase === "lost" || phase === "importing" || refused,
        title: titleOf(
          volume.name,
          phase,
          problem,
          retainedQueryValue(h.queries.operation)?.operation.state ?? null,
        ),
        ...(phase === "importing" || phase === "lost"
          ? {}
          : {
              description: `All files in ${volume.name} will be deleted and replaced with the archive. Managed files are written again when its servers start.${holdsData(volume) ? " A safety backup is taken first." : ""}`,
            }),
        onClose: ImportArchiveMessage.ClickedClose(),
        body: () => [
          operationId !== null
            ? OperationDetail(h, { key: operationId, props: { operationId } })
            : h.div.class("flex flex-col gap-4").children(
                problem === null ? null : RestoreProblem(h, problem, volume.projectId),
                refused ? h.p.class("text-xs text-muted-foreground").children(KEPT) : null,
                phase === "lost"
                  ? Callout(h, {
                      tone: "warning",
                      title: "The connection dropped",
                      children: [
                        "Nothing was imported. If the upload finished, the archive is listed as Uploaded in the project's backups.",
                      ],
                    })
                  : null,
                ArchivePicker(h, {
                  archive,
                  disabled: locked,
                  refusal: model.rejection ?? refusal,
                  onPick: (file) => ImportArchiveMessage.PickedFile({ file }),
                  onClear: ImportArchiveMessage.ClickedClear(),
                  onReject: (rejection) => ImportArchiveMessage.RejectedFile({ rejection }),
                }),
                servers.length === 0
                  ? null
                  : CheckField(h, {
                      key: "restart",
                      label: `Restart ${listed(servers)} after importing`,
                      description: importHint(servers, model.startAgain),
                      checked: model.startAgain,
                      disabled: locked && (!refused || unknown),
                      onChange: (startAgain) => ImportArchiveMessage.ToggledRestart({ startAgain }),
                    }),
                h.p
                  .class("text-xs text-muted-foreground")
                  .children(
                    `The archive's files must fit within the volume's ${Bytes.format(volume.capBytes)} disk limit.`,
                  ),
                sending && archive !== null
                  ? OperationProgressBar(
                      h,
                      { done: Math.min(model.sent, archive.size), total: archive.size },
                      `Uploading ${archive.name}`,
                    )
                  : null,
                phase === "storing"
                  ? h.p
                      .class("text-xs text-muted-foreground")
                      .attr("role", "status")
                      .children(
                        "Upload complete. Alloco is storing the archive, so you can no longer cancel.",
                      )
                  : null,
              ),
        ],
        footer: (dialog) => {
          if (phase === "importing" || phase === "lost" || unknown)
            return [
              Button(h, { onPress: ImportArchiveMessage.ClickedClose(), children: ["Close"] }),
            ];
          if (phase === "stored")
            return [
              refused ? DialogCancel(h, dialog, { label: "Close" }) : null,
              Button(h, {
                variant: "destructive",
                loading: !refused,
                onPress: ImportArchiveMessage.ClickedTryAgain(),
                children: ["Try again"],
              }),
            ];
          return [
            sending
              ? Button(h, {
                  variant: "ghost",
                  disabled: phase === "storing",
                  onPress: ImportArchiveMessage.ClickedCancelUpload(),
                  children: ["Cancel upload"],
                })
              : DialogCancel(h, dialog),
            Button(h, {
              variant: "destructive",
              loading: sending,
              disabled: archive === null || refusal !== null,
              onPress: ImportArchiveMessage.ClickedImport(),
              children: ["Replace and import"],
            }),
          ];
        },
      }),
    );
  },
});
