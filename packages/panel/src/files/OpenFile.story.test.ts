import { Files } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import { ALLOWED } from "../account/shared/accessGates.ts";
import { unitWith } from "../api/TestUnits.ts";
import { notice } from "../ui/notices.ts";
import { RestartServer } from "./fileCommands.ts";
import { fileProblem } from "./fileProblem.ts";
import { ReadFileOnDisk, WriteFile } from "./filesApi.ts";
import { KeepDraft } from "./keptDrafts.ts";
import { OpenFile } from "./OpenFile.ts";
import { OpenFileMessage } from "./openFileProtocol.ts";
import { guardOf } from "./openFileState.ts";

const version = (digit: string) => Files.FileVersion.make(`"sha256:${digit.repeat(64)}"`);
const PATH = "/data/a.txt";

const text = (contents: string, at: string) => ({
  path: PATH,
  version: version(at),
  content: { kind: "text", text: contents, bom: true, eol: "\r\n" } as const,
});

const props = {
  unitId: unitWith().id,
  path: PATH,
  pinned: false,
  up: null,
  artwork: null,
  person: null,
  size: 1,
  readable: true,
  managed: false,
  write: ALLOWED,
  restart: ALLOWED,
  manage: null,
  uploaded: null,
};

const edited = (draft: string) => OpenFileMessage.EditedText({ text: draft });
const save = OpenFileMessage.ClickedSave();
const saved = notice("success", "a.txt saved");

const editing = Effect.map(Story.make(OpenFile, props), (story) =>
  story.loaded("file", text("a", "1")).send(edited("a, edited")).resolve(KeepDraft, undefined),
);

const conflicted = Effect.map(editing, (story) =>
  story.send(save).fail(WriteFile, stale).resolve(ReadFileOnDisk, text("theirs", "9")),
);

const stale = fileProblem("The file changed", null, { code: "stale_revision", status: 409 });

describe("OpenFile", () => {
  it.effect("writes a file back with the byte order mark and line endings it had", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      story.send(save);
      assert.deepInclude(story.pending[0]?.command.args, { bom: true, eol: "\r\n" });
      story
        .resolve(WriteFile, { version: version("3") })
        .sent(ToastProvider, saved)
        .resolve(KeepDraft, undefined);
      assert.isNull(story.model.saving);
    }),
  );

  it.effect("does not save a file that is not text", () =>
    Effect.gen(function* () {
      const story = yield* Story.make(OpenFile, props);
      const content = { kind: "opaque", reason: "This file contains binary data." } as const;
      story
        .loaded("file", { path: PATH, version: version("1"), content })
        .send(edited("x"))
        .resolve(KeepDraft, undefined)
        .send(save);
      assert.isEmpty(story.pending);
    }),
  );

  it.effect("tells an edit made after Save apart from a save still running", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      const guard = () => guardOf(story.model, PATH);
      assert.deepStrictEqual(guard(), { unsaved: PATH, saving: false });
      story.send(save).keepPending(WriteFile);
      assert.deepStrictEqual(guard(), { unsaved: PATH, saving: true });
      story.send(edited("a, edited again")).resolve(KeepDraft, undefined);
      assert.deepStrictEqual(guard(), { unsaved: PATH, saving: false });
      story
        .resolve(WriteFile, { version: version("3") })
        .sent(ToastProvider, saved)
        .resolve(KeepDraft, undefined);
      assert.deepStrictEqual(guard(), { unsaved: PATH, saving: false });
      assert.strictEqual(story.model.draft, "a, edited again");
    }),
  );

  it.effect("overwrites a file that changed on disk only when told to", () =>
    Effect.gen(function* () {
      const story = yield* conflicted;
      story.send(OpenFileMessage.PressedSaveKeys());
      assert.isEmpty(story.pending);
      story.send(save);
      assert.deepInclude(story.pending[0]?.command.args, {
        text: "a, edited",
        version: version("9"),
      });
      story
        .resolve(WriteFile, { version: version("4") })
        .sent(ToastProvider, saved)
        .resolve(KeepDraft, undefined);
      assert.isNull(story.model.conflict);
    }),
  );

  it.effect("reloads what is on disk over the edits", () =>
    Effect.gen(function* () {
      const story = yield* conflicted;
      story.send(OpenFileMessage.ClickedReload()).resolve(KeepDraft, undefined);
      assert.strictEqual(story.model.draft, "theirs");
      assert.isNull(guardOf(story.model, PATH).unsaved);
    }),
  );

  it.effect("recreates a file deleted since it was opened", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      const missing = fileProblem("Not found", null, { status: 404 });
      story.send(save).fail(WriteFile, missing).fail(ReadFileOnDisk, missing).send(save);
      assert.deepInclude(story.pending[0]?.command.args, { version: null });
      story
        .resolve(WriteFile, { version: version("4") })
        .sent(ToastProvider, saved)
        .resolve(KeepDraft, undefined);
    }),
  );

  it.effect("does not take a file for deleted when the disk cannot be read", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      story
        .send(OpenFileMessage.Rechecked())
        .fail(ReadFileOnDisk, fileProblem("Down", null, { status: 503 }));
      assert.isNull(story.model.conflict);
    }),
  );

  it.effect("restarts the server only after the save lands", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      story
        .send(OpenFileMessage.PickedAction({ action: "restart" }))
        .expectExact(WriteFile)
        .resolve(WriteFile, { version: version("3") })
        .sent(ToastProvider, saved)
        .resolve(KeepDraft, undefined)
        .expectExact(RestartServer)
        .resolve(RestartServer, undefined)
        .sent(ToastProvider, notice("success", "The server is restarting"));
    }),
  );

  it.effect("reads a file again after an upload replaced it, and keeps edits to it", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      story
        .props({ ...props, uploaded: { round: 1, size: 3 } })
        .resolve(ReadFileOnDisk, text("new", "5"));
      assert.strictEqual(story.model.draft, "a, edited");
      assert.strictEqual(story.model.conflict?._tag, "Changed");
      story.send(OpenFileMessage.ClickedReload()).resolve(KeepDraft, undefined);
      story.props({ ...props, uploaded: { round: 2, size: 5 } }).loaded("file", text("newer", "6"));
      assert.strictEqual(story.model.draft, "newer");
    }),
  );

  it.effect("keeps a confirmed save when a read from before it answers late", () =>
    Effect.gen(function* () {
      const story = yield* Story.make(OpenFile, props);
      story
        .loaded("file", text("a", "1"))
        .send(OpenFileMessage.Rechecked())
        .keepPending(ReadFileOnDisk)
        .send(edited("mine"))
        .resolve(KeepDraft, undefined)
        .send(save)
        .resolve(WriteFile, { version: version("3") })
        .sent(ToastProvider, saved)
        .resolve(KeepDraft, undefined)
        .resolve(ReadFileOnDisk, text("a", "1"));
      assert.strictEqual(story.model.draft, "mine");
      assert.isNull(story.model.conflict);
      story.resolve(ReadFileOnDisk, text("theirs", "9"));
      assert.strictEqual(story.model.draft, "theirs", "the disk is read again after the save");
    }),
  );

  it.effect("shows an upload that landed while a save was on its way", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      story
        .send(save)
        .keepPending(WriteFile)
        .props({ ...props, uploaded: { round: 1, size: 3 } })
        .resolve(ReadFileOnDisk, text("uploaded", "5"))
        .resolve(WriteFile, { version: version("3") })
        .sent(ToastProvider, saved)
        .resolve(KeepDraft, undefined)
        .resolve(ReadFileOnDisk, text("uploaded", "5"));
      assert.strictEqual(story.model.draft, "uploaded");
      assert.isNull(story.model.conflict);
    }),
  );

  it.effect("tells about an upload that landed while a save failed", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      story
        .send(save)
        .keepPending(WriteFile)
        .props({ ...props, uploaded: { round: 1, size: 3 } })
        .resolve(ReadFileOnDisk, text("uploaded", "5"))
        .fail(WriteFile, fileProblem("Down", null, { status: 503 }))
        .resolve(ReadFileOnDisk, text("uploaded", "5"));
      assert.strictEqual(story.model.draft, "a, edited");
      assert.strictEqual(story.model.conflict?._tag, "Changed");
    }),
  );
});
