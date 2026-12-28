import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import {
  configuredUnit,
  staleRevision,
  testConfig,
  testMount,
  testVolume,
} from "../server/settings/TestUnitSections.ts";
import { SaveUnit } from "../server/settings/unitSectionsApi.ts";
import { FormDialogEvents } from "../ui/makeFormDialog.ts";
import { notice } from "../ui/notices.ts";
import { MountVolumeDialog, MountVolumeDialogMessage } from "./unitVolumeDialogs.ts";

const world = testMount();
const logs = testVolume({ id: Ids.VolumeId.make("vol_4rjwbb"), name: "logs" });
const cache = testMount({
  volumeId: Ids.VolumeId.make("vol_5rjwbb"),
  volumeName: "cache",
  target: "/cache",
});
const unit = configuredUnit({ config: { ...testConfig, mounts: [world] } });
const props = {
  open: true,
  subject: { unit, available: [logs], mayCreate: true },
  mayRestart: false,
};
const save = MountVolumeDialogMessage.ClickedSave({ step: "save" });

describe("MountVolumeDialog", () => {
  it.effect("adds its mount to the mounts someone else saved meanwhile", () =>
    Effect.gen(function* () {
      const story = yield* Story.make(MountVolumeDialog, props);
      story
        .send(
          MountVolumeDialogMessage.Edited({
            draft: { volumeId: "", target: "/logs/", readOnly: true },
          }),
        )
        .send(save);
      const added = { volumeId: logs.id, target: "/logs", readOnly: true };
      const kept = { volumeId: world.volumeId, target: "/data" };
      assert.deepInclude(story.pending[0]?.command.args, {
        revision: 3,
        patch: { mounts: [kept, added] },
      });

      story.fail(SaveUnit, { ...staleRevision, requestId: null });
      story.props({
        ...props,
        subject: {
          ...props.subject,
          unit: { ...unit, revision: 4, config: { ...testConfig, mounts: [world, cache] } },
        },
      });
      story.send(save);
      assert.deepInclude(story.pending[0]?.command.args, {
        revision: 4,
        patch: { mounts: [kept, { volumeId: cache.volumeId, target: "/cache" }, added] },
      });
      story
        .resolve(SaveUnit, undefined)
        .sent(ToastProvider, notice("success", "survival saved"))
        .emitted(FormDialogEvents.Closed({ saved: true }));
    }),
  );
});
