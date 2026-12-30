import { Catalog, Ids, Runtime } from "@alloco/contract";
import { layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";

import { refusal, TestNode } from "../api/TestNode.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import {
  button,
  configuredUnit,
  menuitem,
  replyWith,
  serveVolumes,
  stageOf,
  testConfig,
  testMount,
  testProject,
  testVolume,
  textbox,
  toast,
  unitPath,
  words,
} from "../server/settings/TestUnitSections.ts";
import { VolumesPanel } from "./VolumesPanel.ts";

const Stage = stageOf((h, unitId) => [
  VolumesPanel(h, {
    props: { orgId: testProject.organisationId, projectId: testProject.id, unitId },
  }),
]);

const unit = configuredUnit({ config: { ...testConfig, mounts: [testMount()] } });
const backups = testVolume({ id: Ids.VolumeId.make("vol_4rjwbb"), name: "logs" });
const path = textbox("Mount path in survival");

const opened = Effect.gen(function* () {
  yield* serveVolumes(unit, [testVolume(), backups]);
  const play = yield* HtmlPlay.make(Stage, { unitId: unit.id });
  yield* pass(300);
  return play;
});

layer(PanelTest, { buildPerTest: true })("VolumesPanel", (it) => {
  it.effect("keeps a new mount through a 503", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* opened;
      yield* play.click(button("Mount volume"));
      yield* pass(100);
      yield* play.type(path, "/data/");
      yield* play.expect(words("Another volume is already mounted at this path.")).toHaveCount(1);
      yield* play.type(path, "/logs");

      yield* node.answer(`PATCH ${unitPath()}`, Effect.succeed(refusal(503, "Node restarting")));
      yield* play.click(button("Save"));
      yield* pass(40);
      yield* play.expect(HtmlLocator.role("alert")).toHaveCount(1);
      yield* play.expect(path).toHaveValue("/logs");

      yield* node.answer(
        `PATCH ${unitPath()}`,
        replyWith(Catalog.UnitChange, { unit, operationId: null }),
      );
      yield* play.click(button("Save"));
      yield* pass(100);
      yield* play.expect(path).toBeAbsent();
      yield* play.expect(toast("survival saved")).toHaveCount(1);
    }),
  );

  it.effect("shows disk usage and refuses a limit below it", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* opened;
      yield* play
        .expect(HtmlLocator.role("meter", { name: "Disk used by world" }))
        .toHaveAttribute("aria-valuetext", "4 GiB of 10 GiB, 6 GiB free");
      yield* play.click(button("Actions for world"));
      yield* play.click(menuitem("Change disk limit…"));
      yield* pass(100);
      const limit = HtmlLocator.role("spinbutton", { name: "New disk limit" });
      yield* play.type(limit, "2");
      yield* play
        .expect(words("This volume uses 4 GiB. The limit cannot be lower."))
        .toHaveCount(1);
      yield* play.type(limit, "20");
      yield* node.answer(
        "PATCH /api/volumes/vol_3rjwbb/cap",
        replyWith(Runtime.Volume, testVolume({ capBytes: 20 * 1024 ** 3, revision: 6 })),
      );
      yield* play.click(button("Save limit"));
      yield* pass(100);
      yield* play.expect(toast("Disk limit of world changed")).toHaveCount(1);
    }),
  );
});
