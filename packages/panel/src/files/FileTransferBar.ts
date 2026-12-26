import { Bytes, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Progress, ToastProvider } from "effect/ui/kit";

import { Button } from "../ui/Button.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { plural } from "../ui/format.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { CancelTransfer, isCancelled } from "./fileCommands.ts";
import { nameOf, parentOf } from "./filePaths.ts";
import { FileTransfers, Transfer } from "./fileTransfers.ts";
import { HeldFile, ReleaseFile, UploadFiles, UploadProblem } from "./fileUploads.ts";

export const PickedUploads = Schema.Struct({
  round: Schema.Finite,
  folder: Schema.String,
  files: Schema.Array(HeldFile),
});
type PickedUploads = typeof PickedUploads.Type;

export const TransferMessage = UiSchema.TaggedEnum({
  ChangedTransfer: { transfer: Schema.NullOr(Transfer) },
  PickedFiles: { folder: Schema.String, files: Schema.Array(HeldFile) },
  SucceededUpload: { files: Schema.Array(HeldFile), late: Schema.Boolean },
  FailedUpload: { problem: UploadProblem },
  ConfirmedReplace: { file: HeldFile },
  SkippedReplace: { file: HeldFile },
  ClickedCancel: {},
});

export const TransferEvents = UiSchema.TaggedEnum({ Uploaded: { files: Schema.Array(HeldFile) } });

const upload = (unitId: Ids.UnitId, folder: string, files: ReadonlyArray<HeldFile>) =>
  UploadFiles.make({ unitId, folder, files }).pipe(
    Command.match({
      onSuccess: (late) => TransferMessage.SucceededUpload({ files, late }),
      onFailure: (problem) => TransferMessage.FailedUpload({ problem }),
    }),
  );

const uploaded = (files: ReadonlyArray<HeldFile>, late: boolean) => {
  const [only, ...others] = files;
  if (!late) return `${plural(files.length, "file")} uploaded`;
  return only !== undefined && others.length === 0
    ? `${nameOf(only.path)} was already uploaded`
    : `${files.length} files were already uploaded`;
};

const describeReplace = ({ path, size, over }: HeldFile) => {
  const there =
    over === null
      ? "already exists."
      : `already exists (${Bytes.format(over.size)}, modified ${DateTime.formatLocal(over.modifiedAt, { dateStyle: "medium", timeStyle: "short" })}).`;
  return `${path} ${there} Uploading replaces it with ${Bytes.format(size)} from your computer.`;
};

export const FileTransferBar = Html.component({
  name: "FileTransferBar",
  props: Schema.Struct({ unitId: Ids.UnitId, picked: Schema.NullOr(PickedUploads) }),
  model: Schema.Struct({
    transfer: Schema.NullOr(Transfer),
    asking: Schema.Array(HeldFile),
    lastAsked: Schema.NullOr(HeldFile),
  }),
  message: TransferMessage,
  events: TransferEvents,
}).make({
  init: () => ({ transfer: null, asking: [], lastAsked: null }),
  onPropsChange: ({ picked }, previous) =>
    picked !== null && picked.round !== previous.picked?.round
      ? TransferMessage.PickedFiles({ folder: picked.folder, files: picked.files })
      : undefined,
  update: {
    ChangedTransfer: ($, { transfer }) => $.evolve({ transfer }),
    PickedFiles: ($, { folder, files }) =>
      files.length === 0 ? $.model : $.run(upload($.props.unitId, folder, files)),
    SucceededUpload: ($, { files, late }) =>
      $.emit(TransferEvents.Uploaded({ files })).send(
        ToastProvider,
        notice("success", uploaded(files, late)),
      ),
    FailedUpload: ($, { problem }) => {
      if (isCancelled(problem))
        return $.send(
          ToastProvider,
          notice("info", "Upload cancelled", problem.detail ?? undefined),
        );
      const { conflicts, failed } = problem;
      const next = $.evolve({
        asking: (asking) => [...asking, ...conflicts],
        lastAsked: $.model.asking[0] ?? conflicts[0] ?? $.model.lastAsked,
      });
      return failed === 0 ? next : next.send(ToastProvider, failureNotice(problem.title, problem));
    },
    ConfirmedReplace: ($, { file }) => {
      const asking = $.model.asking.filter(({ id }) => id !== file.id);
      return $.evolve({ asking, lastAsked: asking[0] ?? file }).run(
        upload($.props.unitId, parentOf(file.path), [file]),
      );
    },
    SkippedReplace: ($, { file }) => {
      const asking = $.model.asking.filter(({ id }) => id !== file.id);
      return $.evolve({ asking, lastAsked: asking[0] ?? file }).run(
        ReleaseFile.make({ id: file.id }),
      );
    },
    ClickedCancel: ($) => $.run(CancelTransfer.make({ unitId: $.props.unitId })),
  },
  subscriptions: ({ props }) => [
    Subscription.make(
      "transfer",
      Stream.unwrap(Effect.map(FileTransfers, ({ changes }) => changes(props.unitId))).pipe(
        Stream.map((transfer) => TransferMessage.ChangedTransfer({ transfer })),
      ),
    ),
  ],
  view: (h, { transfer, asking, lastAsked }) =>
    h.div.class("contents").children(
      transfer === null
        ? null
        : Progress(h, {
            key: "progress",
            props: {
              value: transfer.fraction === null ? null : Math.round(transfer.fraction * 100),
            },
            view: (progress) =>
              progress
                .root(
                  h.div.class(
                    "flex min-h-11 min-w-0 shrink-0 items-center gap-2 border-t px-3 text-xs",
                  ),
                )
                .attrs({ "data-slot": "file-transfer", "aria-label": transfer.label })
                .children(
                  h.div.class("flex min-w-0 flex-1 flex-col gap-1.5 py-2").children(
                    h.div.class("flex gap-2 tabular-nums").children(
                      h.p
                        .class("min-w-0 flex-1 truncate")
                        .attr("role", "status")
                        .children(transfer.label),
                      transfer.fraction === null
                        ? null
                        : h.span
                            .class("text-muted-foreground")
                            .attr("aria-hidden", "true")
                            .children(`${Math.round(transfer.fraction * 100)}%`),
                    ),
                    transfer.fraction === null
                      ? null
                      : progress
                          .track(h.div.class("h-1 overflow-hidden rounded-full bg-muted"))
                          .children(
                            progress.indicator(
                              h.div.class(
                                "h-full rounded-full bg-primary motion-safe:transition-all",
                              ),
                            ),
                          ),
                  ),
                  transfer.cancel === "none"
                    ? null
                    : Button(h, {
                        variant: "ghost",
                        size: "toolbar",
                        disabled: transfer.cancel === "asked",
                        onPress: TransferMessage.ClickedCancel(),
                        children: [transfer.cancel === "asked" ? "Cancelling…" : "Cancel"],
                      }),
                ),
          }),
      lastAsked === null
        ? null
        : ConfirmDialog(h, {
            key: `replace:${lastAsked.id}`,
            props: {
              open: asking[0]?.id === lastAsked.id,
              title: `Replace ${nameOf(lastAsked.path)}?`,
              description: describeReplace(lastAsked),
              confirmLabel: "Replace",
              cancelLabel: "Skip",
              pending: false,
              problem: null,
            },
            onEmit: {
              Confirmed: () => TransferMessage.ConfirmedReplace({ file: lastAsked }),
              Closed: () => TransferMessage.SkippedReplace({ file: lastAsked }),
            },
          }),
    ),
});
