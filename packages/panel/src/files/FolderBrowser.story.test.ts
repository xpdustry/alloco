import { Files, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import { ALLOWED } from "../api/accessGates.ts";
import { unitWith } from "../api/TestUnits.ts";
import { ConfirmActionEvents } from "../ui/makeConfirmAction.ts";
import { notice } from "../ui/notices.ts";
import { DeleteFiles, ExtractArchive, MoveFiles } from "./fileCommands.ts";
import { fileProblem } from "./fileProblem.ts";
import { FocusList, FolderBrowser } from "./FolderBrowser.ts";
import { DeleteFilesConfirm, DeleteFilesConfirmMessage } from "./folderDialogs.ts";
import { FolderMessage } from "./folderProtocol.ts";

const entry = (name: string, type: Files.FileEntry["type"] = "file") =>
  Files.FileEntry.make({
    name,
    type,
    size: 10,
    modifiedAt: DateTime.makeUnsafe("2026-12-01T12:00:00Z"),
    mode: "0644",
  });

const entries = [entry("a.txt"), entry("b.txt"), entry("mods.zip"), entry("config", "directory")];

const { id: unitId } = unitWith();

const folder = Effect.map(
  Story.make(FolderBrowser, {
    unitId,
    folder: "/data",
    mounts: [
      {
        volumeId: Ids.VolumeId.make("vol_3rjwbb"),
        volumeName: "data",
        target: "/data",
        readOnly: false,
      },
    ],
    write: ALLOWED,
    manage: ALLOWED,
    dotted: true,
    kept: [],
    dragged: [],
    over: null,
    landed: [],
    busy: false,
  }),
  (story) => story.loaded("listing", { path: "/data", entries, truncated: false }),
);

const pick = (action: string, name: string) =>
  FolderMessage.PickedEntryAction({ action, entry: entry(name) });

describe("FolderBrowser", () => {
  it.effect("selects the rows between two picks, in the order they are shown", () =>
    Effect.gen(function* () {
      const story = yield* folder;
      story
        .send(FolderMessage.ToggledEntry({ name: "config", extend: false }))
        .send(FolderMessage.ToggledEntry({ name: "b.txt", extend: true }));
      assert.sameMembers([...story.model.selected], ["config", "a.txt", "b.txt"]);
    }),
  );

  it.effect("cycles a column's order and selects or clears every row", () =>
    Effect.gen(function* () {
      const story = yield* folder;
      const sort = FolderMessage.ClickedSort({ by: "size" });
      story.send(sort).send(sort);
      assert.deepStrictEqual(story.model.looks["/data"]?.sort, { by: "size", descending: true });
      story.send(sort).send(FolderMessage.SelectedAll());
      assert.strictEqual(story.model.looks["/data"]?.sort, null);
      assert.lengthOf(story.model.selected, entries.length);
      story.send(FolderMessage.ClearedSelection()).resolve(FocusList, undefined);
      assert.isEmpty(story.model.selected);
    }),
  );

  it.effect("keeps a refused delete open with its reason, and clears it once it lands", () =>
    Effect.gen(function* () {
      const refused = fileProblem("Busy", null, { status: 409 });
      const story = yield* Story.make(DeleteFilesConfirm, {
        target: { unitId, folder: "/data", entries: [entry("a.txt")] },
      });
      story.send(DeleteFilesConfirmMessage.Confirmed()).fail(DeleteFiles, refused);
      assert.deepInclude(story.model, { pending: false, problem: { ...refused, code: null } });
      story
        .send(DeleteFilesConfirmMessage.Confirmed())
        .resolve(DeleteFiles, undefined)
        .emitted(ConfirmActionEvents.Closed({ confirmed: true }));
    }),
  );

  it.effect("renames an item within its folder", () =>
    Effect.gen(function* () {
      const story = yield* folder;
      story.send(pick("rename", "a.txt")).send(FolderMessage.SubmittedName({ name: "z.txt" }));
      assert.deepInclude(story.pending[0]?.command.args, {
        moves: [{ from: "/data/a.txt", to: "/data/z.txt" }],
      });
      story.resolve(MoveFiles, undefined);
      assert.isFalse(story.model.open);
    }),
  );

  it.effect("asks before an archive replaces what is there", () =>
    Effect.gen(function* () {
      const story = yield* folder;
      const taken = fileProblem("Exists", null, { code: "already_exists", entries: 3 });
      story.send(pick("extract", "mods.zip")).fail(ExtractArchive, taken);
      assert.deepInclude(story.model.asking, { _tag: "Replace", archive: "mods.zip", count: 3 });
      story.send(FolderMessage.ConfirmedReplace());
      assert.deepInclude(story.pending[0]?.command.args, { replace: true, into: "/data" });
      story
        .resolve(ExtractArchive, undefined)
        .sent(ToastProvider, notice("success", "Archive extracted"));
    }),
  );
});
