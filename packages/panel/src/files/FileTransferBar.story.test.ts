import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import { unitWith } from "../api/TestUnits.ts";
import { notice } from "../ui/notices.ts";
import { CancelTransfer } from "./fileCommands.ts";
import { CANCELLED, fileProblem } from "./fileProblem.ts";
import { FileTransferBar, TransferEvents, TransferMessage } from "./FileTransferBar.ts";
import { ReleaseFile, UploadFiles } from "./fileUploads.ts";

const file = { id: 1, path: "/data/a.jar", size: 10, over: null };
const other = { id: 2, path: "/data/b.jar", size: 10, over: null };

const bar = Story.make(FileTransferBar, { unitId: unitWith().id, picked: null });

const conflicted = Effect.map(bar, (story) =>
  story
    .send(TransferMessage.PickedFiles({ folder: "/data", files: [file, other] }))
    .fail(UploadFiles, {
      ...fileProblem("Some files were not uploaded"),
      conflicts: [file, other],
      failed: 0,
    }),
);

describe("FileTransferBar", () => {
  it.effect("asks about each file that would be replaced, one after the other", () =>
    Effect.gen(function* () {
      const story = yield* conflicted;
      story
        .send(TransferMessage.SkippedReplace({ file }))
        .resolve(ReleaseFile, Component.noop)
        .send(TransferMessage.ConfirmedReplace({ file: other }));
      assert.deepInclude(story.pending[0]?.command.args, { folder: "/data", files: [other] });
      assert.isEmpty(story.model.asking);
      story
        .resolve(UploadFiles, undefined)
        .emitted(TransferEvents.Uploaded({ files: [other] }))
        .sent(ToastProvider, notice("success", "1 file uploaded"));
    }),
  );

  it.effect("cancels a running upload without calling it a failure", () =>
    Effect.gen(function* () {
      const story = yield* bar;
      const cancelled = fileProblem("Cancelled", null, { code: CANCELLED });
      story
        .send(TransferMessage.PickedFiles({ folder: "/data", files: [file] }))
        .keepPending(UploadFiles)
        .send(TransferMessage.ClickedCancel())
        .resolve(CancelTransfer, Component.noop)
        .fail(UploadFiles, { ...cancelled, conflicts: [], failed: 1 })
        .sent(ToastProvider, notice("info", "Upload cancelled"));
    }),
  );
});
