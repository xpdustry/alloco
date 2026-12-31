import { Catalog } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";

import { refusal, TestNode } from "../../api/TestNode.ts";
import { outlastRetries, PanelTest, pass } from "../../api/TestPanel.ts";
import { UnitSettingsPanel } from "./SettingsPanel.ts";
import {
  button,
  configuredUnit,
  dialog,
  replyJson,
  replyWith,
  sentWith,
  serveUnit,
  stageOf,
  staleRevision,
  toast,
  unitPath,
  words,
} from "./TestUnitSections.ts";

const Stage = stageOf((h, unitId) => [UnitSettingsPanel(h, { props: { unitId } })]);

const unit = configuredUnit();
const cpu = HtmlLocator.role("spinbutton", { name: "CPU" });

const editingLimits = Effect.gen(function* () {
  yield* serveUnit(unit);
  const play = yield* HtmlPlay.make(Stage, { unitId: unit.id });
  yield* pass(200);
  yield* play.click(button("Edit resources"));
  yield* play.expect(dialog).toHaveAccessibleName("Edit resources");
  return play;
});

layer(PanelTest, { buildPerTest: true })("UnitSettingsPanel", (it) => {
  it.effect("refuses limits it cannot read, and closes on Cancel", () =>
    Effect.gen(function* () {
      const play = yield* editingLimits;
      yield* play.expect(button("Save")).toBeDisabled();
      yield* play.type(cpu, "nope");
      yield* play.expect(words("Enter 0.01 cores or more.")).toHaveCount(1);
      yield* play.type(cpu, "1.5");
      yield* play.expect(button("Save")).toBeEnabled();

      yield* play.click(button("Cancel"));
      yield* pass(100);
      yield* play.expect(dialog).toBeAbsent();
    }),
  );

  it.effect("keeps the draft through a 503 and saves it on the next try", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* editingLimits;
      yield* node.answer(`PATCH ${unitPath()}`, Effect.succeed(refusal(503, "Node restarting")));
      yield* play.type(cpu, "1.5");
      yield* play.click(button("Save"));
      yield* pass(40);
      yield* play.expect(HtmlLocator.role("alert")).toHaveCount(1);
      yield* play.expect(cpu).toHaveValue("1.5");

      yield* node.answer(
        `PATCH ${unitPath()}`,
        replyWith(Catalog.UnitChange, { unit, operationId: null }),
      );
      yield* play.click(button("Save"));
      yield* pass(100);
      yield* play.expect(cpu).toBeAbsent();
      yield* play.expect(toast("survival saved")).toHaveCount(1);
    }),
  );

  it.effect("merges a draft with a newer revision instead of losing either", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* editingLimits;
      yield* play.type(cpu, "1.5");
      yield* node.answer(`PATCH ${unitPath()}`, replyJson(staleRevision, 409));
      yield* serveUnit({
        ...unit,
        revision: 4,
        limits: { ...unit.limits, memoryMiB: 4096 },
      });
      yield* play.click(button("Save"));
      yield* pass(200);
      yield* play.expect(words("survival changed while you were editing")).toHaveCount(1);
      yield* play.expect(cpu).toHaveValue("1.5");
      yield* play.expect(HtmlLocator.role("spinbutton", { name: "Memory" })).toHaveValue("4");
      yield* play.expect(button("Save")).toBeEnabled();
      yield* play.expect(HtmlLocator.role("alert")).toBeAbsent();
    }),
  );

  it.effect("keeps the settings on screen while the node cannot answer", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(unit);
      const play = yield* HtmlPlay.make(Stage, { unitId: unit.id });
      yield* pass(200);
      yield* node.answer(`GET ${unitPath()}`, Effect.succeed(refusal(503, "Node restarting")));
      yield* node.rename("creative");
      yield* outlastRetries;
      yield* play.expect(words("Could not refresh this server")).toHaveCount(1);
      yield* play.expect(button("Edit resources")).toBeEnabled();
    }),
  );

  it.effect("keeps a resources edit on top of what someone else saves meanwhile", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* editingLimits;
      yield* play.type(cpu, "1.5");
      const theirs = { ...unit.limits, pidsLimit: unit.limits.pidsLimit + 11 };
      yield* serveUnit({ ...unit, revision: unit.revision + 1, limits: theirs });
      yield* node.changedOnNode("unit");
      yield* pass(60, "50 millis");
      yield* play.expect(words("survival changed while you were editing")).toHaveCount(1);
      yield* play
        .expect(HtmlLocator.role("spinbutton", { name: "Processes" }))
        .toHaveValue(`${theirs.pidsLimit}`);
      yield* play.expect(cpu).toHaveValue("1.5");

      const save = `PATCH ${unitPath()}`;
      yield* node.answer(
        save,
        replyWith(Catalog.UnitChange, {
          unit: { ...unit, revision: unit.revision + 2 },
          operationId: null,
        }),
      );
      yield* play.click(button("Save"));
      yield* pass(100);
      yield* play.expect(cpu).toBeAbsent();
      const sent = yield* sentWith(save);
      assert.lengthOf(sent, 1);
      assert.deepInclude(sent[0], {
        revision: unit.revision + 1,
        limits: { ...theirs, cpuMillis: 1500 },
      });
    }),
  );
});
