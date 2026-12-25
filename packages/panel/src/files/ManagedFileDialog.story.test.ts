import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import { notice } from "../ui/notices.ts";
import {
  configuredUnit,
  staleRevision,
  testManagedFile,
} from "../unit-sections/TestUnitSections.ts";
import { ChangeManagedFile } from "../unit-sections/unitManagedFilesApi.ts";
import {
  ManagedFileDialog,
  ManagedFileDialogEvents,
  ManagedFileDialogMessage,
} from "./ManagedFileDialog.ts";

const unitId = configuredUnit().id;
const file = testManagedFile();
const { projectId } = configuredUnit();
const base = { open: true, unitId, projectId, folder: null } as const;
const edited = ManagedFileDialogMessage.EditedContent({ content: "motd=mine" });
const save = ManagedFileDialogMessage.ClickedSave();

describe("ManagedFileDialog", () => {
  it.effect("sends only the changed fields, and warns before it replaces newer contents", () =>
    Effect.gen(function* () {
      const story = yield* Story.make(ManagedFileDialog, { ...base, file, files: [file] });
      story.send(edited).send(save);
      const change = { op: "update", fileId: file.id, revision: 2, content: "motd=mine" } as const;
      assert.deepStrictEqual(story.pending[0]?.command.args, {
        unitId,
        target: file.target,
        change,
      });
      story.fail(ChangeManagedFile, { ...staleRevision, requestId: null });

      const latest = testManagedFile({ content: "motd=theirs", executable: true, revision: 3 });
      story.props({ ...base, file: latest, files: [latest] });
      assert.deepInclude(story.model.rebased, {
        detail: "Your edits to contents replace newer values. Review them before you save.",
      });
      story.send(save);
      assert.deepInclude(story.pending[0]?.command.args, { change: { ...change, revision: 3 } });
      story
        .resolve(ChangeManagedFile, undefined)
        .sent(ToastProvider, notice("success", `${file.target} saved`))
        .emitted(ManagedFileDialogEvents.Closed());
    }),
  );

  it.effect("creates the file again when someone removed it", () =>
    Effect.gen(function* () {
      const story = yield* Story.make(ManagedFileDialog, { ...base, file, files: [file] });
      story
        .send(edited)
        .props({ ...base, file: null, files: [] })
        .send(save);
      assert.deepInclude(story.pending[0]?.command.args, {
        change: { op: "create", target: file.target, content: "motd=mine", executable: false },
      });
      story
        .resolve(ChangeManagedFile, undefined)
        .sent(ToastProvider, notice("success", `${file.target} saved`))
        .emitted(ManagedFileDialogEvents.Closed());
    }),
  );
});
