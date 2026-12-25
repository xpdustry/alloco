import { Access, Alerts, Events, Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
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
import { accessLayer } from "../operations/accessChecks.ts";
import { operationsLayer } from "../operations/operationsApi.ts";
import { AT, followsEvents, json } from "../operations/TestOperations.ts";
import { Toaster } from "../ui/toasts.ts";
import { Viewport } from "../ui/Viewport.ts";
import { alertsLayer } from "./alertsApi.ts";
import { AlertsCenter } from "./AlertsCenterScreen.ts";
import { FaultSummaryBadge } from "./FaultSummaryBadge.ts";
import { alertWith } from "./TestAlerts.ts";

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
        view: () =>
          Toaster(h, [
            h.header(FaultSummaryBadge(h, { key: "badge", props: {} })),
            AlertsCenter(h, { key: "center", props: { scope: null } }),
          ]),
      }),
  })
  .pipe(
    Component.provide(
      Layer.provideMerge(Layer.mergeAll(alertsLayer, operationsLayer, accessLayer), PanelLive),
    ),
  );

const listed = (alerts: ReadonlyArray<Alerts.Alert>, nextBefore: Ids.AlertId | null = null) =>
  json(Alerts.AlertList, { cursor: Events.formatCursor("boot", 1), alerts, nextBefore });

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
const LIST = "GET /v1/alerts";

const signedIn = Effect.gen(function* () {
  const node = yield* TestNode;
  yield* node.answer("GET /v1/events", Effect.never);
  yield* node.answer("GET /v1/me", Effect.succeed(refusal(403, "Hidden")));
  yield* node.answer(
    "GET /v1/orgs",
    Effect.succeed({ status: 200, body: `{"cursor":"boot:1","organisations":[]}` }),
  );
  yield* node.answer(
    "GET /v1/operations",
    json(Runtime.OperationList, { cursor: "boot:1", operations: [], nextBefore: null }),
  );
  const allow = { status: "allow", reason: null, missing: [], extendUrl: null } as const;
  yield* node.answer(
    "POST /v1/checks",
    json(Access.CheckResult, { cursor: "boot:1", decisions: [allow, allow] }),
  );
  return node;
});

layer(PanelTest, { buildPerTest: true })("AlertsCenter", (it) => {
  it.effect("acknowledges an alert, then resolves it", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      const open = alertWith();
      const seen = alertWith({ acknowledgedAt: AT, acknowledgedBy: "system" });
      yield* node.answer(LIST, listed([open]));
      yield* node.answer(
        `POST /v1/alerts/${open.id}/acknowledge`,
        Effect.andThen(node.answer(LIST, listed([seen])), json(Alerts.Alert, seen)),
      );
      yield* node.answer(
        `POST /v1/alerts/${open.id}/resolve`,
        Effect.andThen(
          node.answer(LIST, listed([])),
          json(Alerts.Alert, { ...seen, resolvedAt: AT }),
        ),
      );
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* play
        .expect(
          Locator.text("1 server halted, 1 alert to review").pipe(
            Locator.inside(HtmlLocator.role("banner")),
          ),
        )
        .toHaveCount(1);
      yield* play.click(button(/old-name crash loop/u));
      yield* pass(20);
      yield* play.expect(Locator.text("Crashed 3 times. Auto-restart is paused.")).toHaveCount(1);
      yield* play.expect(button("Resolve")).toBeAbsent();
      yield* play.click(button("Acknowledge"));
      yield* pass(60);
      yield* play.click(button("Resolve"));
      yield* pass(60);
      yield* play.expect(Locator.text("Nothing needs attention")).toHaveCount(2);
      yield* play.expect(button(/crash loop/u)).toBeAbsent();
    }),
  );

  it.effect("narrows by severity and reads resolved alerts apart", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      const token = alertWith({
        id: Ids.AlertId.make("alr_4rjwbb"),
        kind: "token_expiring",
        severity: "warning",
        scope: "person:per_3rjwbb",
        subject: "token:tok_3rjwbb",
        detail: { token: "ci" },
      });
      yield* node.answer(LIST, listed([alertWith(), token]));
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* play.expect(button(/ci expires soon/u)).toHaveText(/Your account/u);
      yield* play.click(HtmlLocator.role("combobox", { name: "Severity" }));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("option", { name: /warning/iu }));
      yield* pass(20);
      yield* play.expect(button(/crash loop/u)).toBeAbsent();
      yield* play.expect(button(/ci expires soon/u)).toHaveCount(1);
      yield* node.answer(LIST, listed([]));
      yield* play.click(HtmlLocator.role("combobox", { name: "Alert status" }));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("option", { name: "Resolved" }));
      yield* pass(20);
      yield* pass(60);
      yield* play.expect(button(/ci expires soon/u)).toBeAbsent();
      const asked = yield* node.asked;
      assert.isAbove(asked.filter((each) => each === LIST).length, 1);
    }),
  );
});
