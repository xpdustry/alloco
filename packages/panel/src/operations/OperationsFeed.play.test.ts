import { Events, Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { refusal, TestNode } from "../api/TestNode.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { PanelLive } from "../api/TestPanel.ts";
import { Toaster } from "../ui/toasts.ts";
import { Viewport } from "../ui/Viewport.ts";
import { accessLayer } from "./accessChecks.ts";
import { operationsLayer } from "./operationsApi.ts";
import { OperationsFeed } from "./OperationsFeedScreen.ts";
import {
  answerEvents,
  answerOperation,
  AT,
  doneOperation,
  followsEvents,
  json,
  operationWith,
  stepWith,
} from "./TestOperations.ts";

const Stage = Html.component({
  name: "Stage",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
})
  .make({
    init: () => ({}),
    update: {},
    subscriptions: () => [followsEvents],
    view: (h) =>
      Viewport(h, {
        props: { initial: "desktop" },
        view: () => Toaster(h, [OperationsFeed(h, { key: "feed", props: { scope: null } })]),
      }),
  })
  .pipe(
    Component.provide(Layer.provideMerge(Layer.merge(operationsLayer, accessLayer), PanelLive)),
  );

const older = operationWith({ id: Ids.OperationId.make("op_4rjwbb"), kind: "unit.create" });
const listed = (
  operations: ReadonlyArray<Runtime.Operation>,
  seq: number,
  nextBefore: Ids.OperationId | null = null,
) =>
  json(Runtime.OperationList, { cursor: Events.formatCursor("boot", seq), operations, nextBefore });

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
const LIST = "GET /v1/operations";

const changed = Schema.encodeEffect(Schema.fromJsonString(Events.OperationChangedEvent))({
  type: "operation.changed",
  id: Events.formatCursor("boot", 5),
  at: AT,
  scope: doneOperation.scope,
  resourceId: doneOperation.id,
  revision: null,
  data: { state: "done", currentStep: null, steps: [{ index: 0, state: "done" }] },
}).pipe(Effect.orDie);

const signedIn = Effect.flatMap(TestNode, ({ answer }) =>
  Effect.all(
    [
      answer("GET /v1/me", Effect.succeed(refusal(403, "Hidden"))),
      answer(
        "GET /v1/orgs",
        Effect.succeed({ status: 200, body: `{"cursor":"boot:1","organisations":[]}` }),
      ),
    ],
    { concurrency: 1 },
  ),
);

layer(PanelTest, { buildPerTest: true })("OperationsFeed", (it) => {
  it.effect("moves the list and the open detail along when the node reports a step", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* signedIn;
      yield* node.answer(LIST, listed([operationWith()], 1));
      yield* answerOperation(operationWith());
      const reported = yield* Deferred.make<void>();
      yield* answerEvents(
        Effect.gen(function* () {
          yield* Deferred.await(reported);
          yield* node.answer(LIST, listed([doneOperation], 5));
          yield* node.answer(
            `GET /v1/operations/${doneOperation.id}`,
            json(Runtime.OperationSnapshot, {
              cursor: Events.formatCursor("boot", 5),
              operation: doneOperation,
            }),
          );
        }),
        changed,
      );
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* play.expect(button(/Volume backup/u)).toHaveText(/0 of 2 steps.*Running/u);
      yield* play.click(button(/Volume backup/u));
      yield* pass(20);
      const steps = HtmlLocator.role("list", { name: "Operation steps" });
      yield* play.expect(steps).toHaveText(/Copy the volume into an archive.*Started/u);
      yield* Deferred.succeed(reported, undefined);
      yield* pass(200);
      yield* play.expect(steps).toHaveText(/Copy the volume into an archive.*Finished.*4 s/u);
      yield* play.expect(Locator.text("2 of 2 steps")).toHaveCount(0);
      yield* play
        .expect(HtmlLocator.role("list", { name: "Operations" }))
        .toHaveText(/2 of 2 steps/u);
    }),
  );

  it.effect("adds older operations below, and keeps them when the next page fails", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* signedIn;
      yield* node.answer("GET /v1/events", Effect.never);
      yield* node.answer(LIST, listed([operationWith()], 1, operationWith().id));
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* node.answer(LIST, Effect.succeed(refusal(503, "The node is starting")));
      yield* play.click(button("Load more"));
      yield* pass(20);
      yield* play.expect(Locator.text("Could not load older operations")).toHaveCount(1);
      yield* play.expect(button(/Volume backup/u)).toHaveCount(1);
      yield* node.answer(LIST, listed([older], 2));
      yield* play.click(button("Try again"));
      yield* pass(20);
      yield* play.expect(button(/Volume backup/u)).toHaveCount(1);
      yield* play.expect(button(/Unit create/u)).toHaveCount(1);
      yield* play.expect(button("Load more")).toBeAbsent();
    }),
  );

  it.effect("stops an operation that is packing an archive", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* signedIn;
      yield* node.answer("GET /v1/events", Effect.never);
      const packing = operationWith({
        kind: "files.helper",
        steps: [stepWith({ tag: "storage.files.archive" })],
        progress: { done: 512, total: 1024 },
      });
      const cancelled = {
        ...packing,
        state: "cancelled" as const,
        finishedAt: DateTime.add(AT, { seconds: 9 }),
        steps: [stepWith({ tag: "storage.files.archive", state: "cancelled", finishedAt: AT })],
      };
      const cancel = `POST /v1/operations/${packing.id}/cancel`;
      yield* node.answer(LIST, listed([packing], 1));
      yield* answerOperation(packing);
      yield* node.answer(
        cancel,
        Effect.gen(function* () {
          yield* answerOperation(cancelled, 2).pipe(Effect.provideService(TestNode, node));
          return yield* json(Runtime.Operation, cancelled);
        }),
      );
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* play.click(button(/Files helper/u));
      yield* pass(20);
      yield* play.expect(HtmlLocator.role("progressbar")).toHaveAttribute("aria-valuenow", "50");
      yield* play.click(button("Stop operation"));
      yield* pass(100);
      const asked = yield* node.asked;
      assert.include(asked, cancel);
      yield* play
        .expect(HtmlLocator.role("list", { name: "Operation steps" }))
        .toHaveText(/Finished/u);
      yield* play.expect(button("Stop operation")).toBeAbsent();
    }),
  );
});
