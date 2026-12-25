import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import { unitWith } from "../api/TestUnits.ts";
import { notice } from "../ui/notices.ts";
import { FilesPanelNoDeps } from "./FilesPanel.ts";
import { FilesMessage } from "./filesProtocol.ts";
import { HoldFiles } from "./fileUploads.ts";

const unit = unitWith();

const props = {
  unitId: unit.id,
  projectId: unit.projectId,
  search: "",
  readable: true,
  readsUsage: false,
  up: null,
  artwork: null,
};

const checksOf = (unitId: typeof unit.id) => [
  { action: "files.read", targets: { unit: unitId } } as const,
  { action: "files.write", targets: { unit: unitId } } as const,
  { action: "files.saveAndRestart", targets: { unit: unitId } } as const,
];

const panel = (search = "") =>
  Effect.map(Story.make(FilesPanelNoDeps, { ...props, search }), (story) =>
    story
      .loaded("access", {
        cursor: "boot:1",
        answers: checksOf(unit.id).map((check) => ({
          check,
          decision: { status: "allow", reason: null, missing: [], extendUrl: null } as const,
        })),
      })
      .keepPending("me")
      .keepPending("pins")
      .loaded("roots", {
        mounts: [
          {
            volumeId: Ids.VolumeId.make("vol_3rjwbb"),
            volumeName: "data",
            target: "/data",
            readOnly: false,
          },
        ],
      }),
  );

describe("FilesPanel", () => {
  it.effect("hands picked files to the transfer bar, each pick once", () =>
    Effect.gen(function* () {
      const story = yield* panel();
      const file = new File(["abc"], "mod.jar");
      const held = [{ id: 7, path: "/data/mod.jar", size: 3, over: null }];
      story
        .send(FilesMessage.PickedFiles({ folder: "/data", files: [file] }))
        .resolve(HoldFiles, held);
      assert.deepStrictEqual(story.model.picked, { round: 1, folder: "/data", files: held });
    }),
  );

  it.effect("does not move the open file or a folder around it", () =>
    Effect.gen(function* () {
      const story = yield* panel("?file=%2Fdata%2Fmods%2Fa.jar");
      story
        .keepPending("beside")
        .send(FilesMessage.PickedMoves({ moves: [{ from: "/data/mods", to: "/data/old" }] }))
        .sent(ToastProvider, notice("info", "Close a.jar before moving it"));
      assert.isEmpty(story.pending);
    }),
  );
});
