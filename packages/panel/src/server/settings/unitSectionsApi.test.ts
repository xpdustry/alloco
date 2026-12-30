import { Catalog, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { Renderer } from "effect/ui";
import { Html } from "effect/ui/html";

import { bodyOf } from "../../access/TestAccount.ts";
import { refusal, TestNode } from "../../api/TestNode.ts";
import { PanelLive, PanelTest } from "../../api/TestPanel.ts";
import { SaveUnit, UnitSectionsClient } from "./unitSectionsApi.ts";

const operationId = Ids.OperationId.make("op_3rjwbb");
const Saved = Schema.Struct({ unit: Catalog.Unit, operationId: Ids.OperationId });

const host = {
  focus: () => {},
  blur: () => {},
  scrollIntoView: () => {},
  measure: () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }),
  select: () => {},
  requestSubmit: () => true,
  showPicker: () => true,
};

layer(
  SaveUnit.layerLasting.pipe(
    Layer.provide(UnitSectionsClient.layer),
    Layer.provideMerge(PanelLive),
    Layer.provideMerge(PanelTest),
    Layer.provideMerge(Layer.merge(Layer.succeed(Html.Host, host), Layer.mock(Renderer.Refs, {}))),
  ),
  { buildPerTest: true },
)("SaveUnit", (it) => {
  it.effect("does not call a save refused that the node took and never said the end of", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const { unit } = yield* node.served;
      yield* node.answer(`PATCH /api/units/${unit.id}`, bodyOf(Saved, { unit, operationId }));
      yield* node.answer(
        `GET /api/operations/${operationId}`,
        Effect.succeed(refusal(503, "Down")),
      );
      const save = yield* SaveUnit;
      const saving = yield* Effect.forkChild(
        Effect.flip(
          save({
            unitId: unit.id,
            projectId: unit.projectId,
            name: unit.name,
            revision: unit.revision,
            patch: {},
            step: "restart",
          }),
        ),
      );
      yield* TestClock.adjust("1 second").pipe(Effect.repeat({ times: 90 }));
      const problem = yield* Fiber.join(saving);
      assert.isTrue(problem.unconfirmed);
    }),
  );
});
