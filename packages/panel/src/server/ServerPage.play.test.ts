import { Catalog, Ids, Sources } from "@alloco/contract";
import { assert, layer, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { LiveEvents } from "../api/LiveEvents.ts";
import { DeleteUnit, PowerUnit, RenameUnit } from "../api/serverCommands.ts";
import { CheckAccess, GetNodeIdentity, GetProject } from "../api/sharedQueries.ts";
import { refusal, TestNode } from "../api/TestNode.ts";
import { PanelTest, pass, slowly } from "../api/TestPanel.ts";
import { PanelLive } from "../api/TestPanel.ts";
import { unitWith } from "../api/TestUnits.ts";
import { backupsOpsAlertsHistoryLayer } from "../backups/backupsOpsAlertsHistoryLayer.ts";
import { LocalChoices } from "../browser/localChoices.ts";
import { FileTransfers } from "../files/fileTransfers.ts";
import { GoTo, Navigation } from "../navigation/Navigation.ts";
import { ServerTab } from "../navigation/routes.ts";
import { ShellDialogs } from "../shell/ShellDialogs.ts";
import { Toaster } from "../ui/toasts.ts";
import { SOURCE_FORM, UnsavedForms } from "../ui/UnsavedForms.ts";
import { Viewport } from "../ui/Viewport.ts";
import {
  allowEverything,
  configuredUnit,
  replyWith,
  serveSource,
  serveUnit,
  serveVolumes,
  testConfig,
  testMount,
  testSource,
  testVolume,
  unitPath,
} from "../unit-sections/TestUnitSections.ts";
import { DeployUnit, GetUnitSource } from "../unit-sections/unitSourceApi.ts";
import { LeaveServer } from "./LeaveServer.ts";
import { ServerPage } from "./ServerPage.ts";

const ServerPageTest = ServerPage.pipe(
  Component.provide([
    PowerUnit.layerLasting,
    RenameUnit.layerLasting,
    DeleteUnit.layerLasting,
    LeaveServer.layer,
    GoTo.layer,
    GetUnitSource.layerLive,
    DeployUnit.layerLasting,
  ]),
);

/** The console takes a while to close, and the next place is on show before it has. */
const slowToClose = Layer.effect(
  LocalChoices,
  Effect.map(Navigation, ({ setArriving }) => {
    const closing = Effect.sync(() => setArriving(false)).pipe(
      Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 20 })),
    );
    return LocalChoices.of({
      read: () => "off",
      write: () => undefined,
      follow: (key) =>
        key === "alloco_console_wrap"
          ? Stream.never.pipe(Stream.ensuring(closing))
          : Stream.make("off"),
    });
  }),
);

class SilentSocket extends EventTarget {
  close() {}
  send() {}
}

const silentConsole = Effect.acquireRelease(
  Effect.sync(() => {
    vi.stubGlobal("location", { href: "http://node.test/", origin: "http://node.test" });
    vi.stubGlobal("WebSocket", SilentSocket);
  }),
  () => Effect.sync(() => vi.unstubAllGlobals()),
);

const StageMessage = UiSchema.TaggedEnum({ ClickedAway: {} });

const Stage = Html.component({
  name: "Stage",
  props: Schema.Struct({ unitId: Ids.UnitId, tab: Schema.optionalKey(ServerTab) }),
  model: Schema.Struct({ left: Schema.Boolean }),
  message: StageMessage,
})
  .make({
    init: () => ({ left: false }),
    update: { ClickedAway: () => ({ left: true }) },
    subscriptions: () => [
      Subscription.make(
        "live",
        Stream.unwrap(Effect.map(LiveEvents, ({ follow }) => follow)).pipe(Stream.drain),
      ),
    ],
    view: (h, { left }) =>
      Viewport(h, {
        props: { initial: "desktop" },
        view: () =>
          Toaster(h, [
            h.button.on("click", StageMessage.ClickedAway()).children("Go elsewhere"),
            ShellDialogs(h, {
              key: "dialogs",
              view: () =>
                h.div.children(
                  left
                    ? null
                    : ServerPageTest(h, {
                        key: "page",
                        props: {
                          unitId: h.props.unitId,
                          tab: h.props.tab ?? "overview",
                          search: "",
                        },
                      }),
                ),
            }),
          ]),
      }),
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(
        backupsOpsAlertsHistoryLayer,
        CheckAccess.layerLive,
        GetProject.layerLive,
        GetNodeIdentity.layerLive,
        slowToClose,
        FileTransfers.layer,
      ).pipe(Layer.provideMerge(PanelLive)),
    ),
  );

const toast = (words: string) =>
  Locator.text(words).pipe(Locator.inside(Locator.className("toast-root")));

const refreshProblem = Locator.make("the refresh problem", (root) =>
  Locator.attr("data-slot", "alert")
    .all(root)
    .filter((alert) => Locator.text("Could not refresh this server").all(alert).length > 0),
);

const title = HtmlLocator.role("heading", { level: 1 });
const unitId = unitWith().id;

layer(PanelTest, { buildPerTest: true })("ServerPage", (it) => {
  it.effect("catches up with a burst of events without cutting off a read", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* HtmlPlay.make(Stage, { unitId });
      yield* pass(100);
      yield* play.expect(title).toHaveText(/^survivalRunning/u);
      const reads = Effect.map(
        node.asked,
        (asked) => asked.filter((each) => each === `GET /v1/units/${unitId}`).length,
      );
      const before = yield* reads;

      for (let index = 0; index < 200; index += 1) {
        yield* node.rename(`survival-${index}`);
        yield* pass(1);
      }
      yield* pass(200);

      yield* play.expect(title).toHaveText(/^survival-199Running/u);
      const { cut } = yield* node.served;
      const after = yield* reads;
      assert.strictEqual(cut, 0);
      assert.isAtMost(after - before, 7);
    }),
  );

  it.effect("never shows the old name again once someone renames", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* node.answer("POST /v1/checks", allowEverything);
      const play = yield* HtmlPlay.make(Stage, { unitId });
      yield* pass(100);
      yield* node.rename("survival-eu");
      yield* pass(4);

      yield* play.click(HtmlLocator.role("button", { name: "More actions" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Rename" }));
      yield* play.expect(HtmlLocator.role("dialog")).toHaveAccessibleName("Rename server");
      yield* play.type(HtmlLocator.role("textbox", { name: "Name" }), "creative");
      yield* play.click(HtmlLocator.role("button", { name: "Rename" }));

      for (let step = 0; step < 200; step += 1) {
        yield* play.expect(title).toHaveText(/^creativeRunning/u);
        yield* pass(1);
      }
      const { unit } = yield* node.served;
      assert.strictEqual(unit.name, "creative");
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
    }),
  );

  it.effect("says why it cannot start on half restored files, and where to go", () =>
    Effect.gen(function* () {
      const unit = configuredUnit({
        observedState: "stopped",
        wantedState: "running",
        runtime: { ...unitWith().runtime, cause: Catalog.STOPPED_FOR_RESTORE },
        config: { ...testConfig, mounts: [testMount()] },
      });
      const incomplete = {
        held: false,
        operation: null,
        safety: Ids.BackupId.make("bak_3rjwbb"),
        available: true,
      } as const;
      yield* serveVolumes(unit, [testVolume({ incomplete })]);
      const play = yield* HtmlPlay.make(Stage, { unitId });
      yield* pass(300);
      yield* play.expect(Locator.text("A restore stopped halfway")).toHaveCount(1);
      yield* play.expect(Locator.text("Stopped unexpectedly")).toBeAbsent();
      yield* play.expect(title).toHaveText(/^survivalWaiting/u);
      yield* play
        .expect(HtmlLocator.role("button", { name: "Start" }))
        .toHaveAttribute("aria-disabled", "true");
      const link = HtmlLocator.role("link", { name: "Open Volumes" });
      yield* play.expect(link).toHaveAttribute("href", /\/volumes$/u);
    }),
  );

  it.effect("keeps showing a server it cannot refresh, and drops one that is gone", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* HtmlPlay.make(Stage, { unitId });
      yield* pass(100);
      const read = `GET /v1/units/${unitId}`;
      yield* node.answer(read, Effect.succeed(refusal(503, "The node is starting")));
      yield* node.rename("survival-eu");
      yield* pass(100);
      yield* play.expect(title).toHaveText(/^survivalRunning/u);
      yield* play.expect(Locator.text("Could not refresh this server")).toHaveCount(1);
      yield* node.answer(read, Effect.succeed(refusal(404, "Not found")));
      yield* play.click(
        HtmlLocator.role("button", { name: "Try again" }).pipe(Locator.inside(refreshProblem)),
      );
      yield* pass(100);
      yield* play.expect(Locator.text("Server not found")).toHaveCount(1);
    }),
  );

  it.effect.each([
    {
      says: [
        "Could not stop survival",
        "Not enough disk space on the node. Free up space and try again. The disk is full.",
      ],
      status: 409,
      body: `{"type":"https://alloco.dev/problems/conflict","status":409,"title":"Conflict","code":"node_disk_full","detail":"The disk is full."}`,
    },
    {
      says: ["survival stopped"],
      status: 200,
      body: `{"unitId":"${unitId}","action":"stop","state":"stopped"}`,
    },
  ])("finishes a stop someone walked away from, and says $says.0", ({ says, status, body }) =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const { reply, sent } = yield* slowly("300 millis", { status, body });
      yield* node.answer(`POST /v1/units/${unitId}/actions/stop`, reply);
      yield* node.answer("POST /v1/checks", allowEverything);
      const play = yield* HtmlPlay.make(Stage, { unitId });
      yield* pass(100);
      yield* play.click(HtmlLocator.role("button", { name: "Stop" }));
      yield* pass(10);
      yield* play.click(HtmlLocator.role("button", { name: "Go elsewhere" }));
      yield* play.expect(title).toBeAbsent();
      const early = yield* sent;
      assert.isFalse(early);

      yield* pass(100);
      const finished = yield* sent;
      assert.isTrue(finished, "the request is not cut off");
      for (const words of says) yield* play.expect(toast(words)).toHaveCount(1);
    }),
  );

  it.effect("says once that a stop was refused when someone leaves and comes straight back", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const { setArriving } = yield* Navigation;
      const { reply, sent } = yield* slowly("300 millis", refusal(409, "The server is busy"));
      yield* node.answer(`POST /v1/units/${unitId}/actions/stop`, reply);
      yield* node.answer("POST /v1/checks", allowEverything);
      const play = yield* HtmlPlay.make(Stage, { unitId });
      const toasts = Locator.className("toast-root");
      yield* pass(100);
      yield* play.click(HtmlLocator.role("button", { name: "Stop" }));
      setArriving(true);
      yield* pass(100);
      const answered = yield* sent;
      assert.isTrue(answered);
      yield* play.expect(toasts).toBeAbsent();
      setArriving(false);
      yield* pass(20);
      yield* play.expect(toasts).toHaveCount(1);
    }),
  );

  it.effect("says that a stop was refused while its console was still closing", () =>
    Effect.gen(function* () {
      yield* silentConsole;
      const node = yield* TestNode;
      const { setArriving } = yield* Navigation;
      const { reply, sent } = yield* slowly("300 millis", refusal(409, "The server is busy"));
      yield* node.answer(`POST /v1/units/${unitId}/actions/stop`, reply);
      yield* node.answer("POST /v1/checks", allowEverything);
      const play = yield* HtmlPlay.make(Stage, { unitId, tab: "console" });
      yield* pass(100);
      yield* play.click(HtmlLocator.role("button", { name: "Stop" }));
      setArriving(true);
      yield* pass(100);
      const answered = yield* sent;
      assert.isTrue(answered);
      yield* play.click(HtmlLocator.role("button", { name: "Go elsewhere" }));
      yield* pass(20);
      yield* play.expect(title).toBeAbsent();
      yield* play.expect(Locator.className("toast-root")).toHaveCount(1);
      yield* play.expect(toast("Could not stop survival")).toHaveCount(1);
    }),
  );

  it.effect("deploys in one press, says that it runs and how it ended", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(configuredUnit());
      const operationId = Ids.OperationId.make("op_3rjwbb");
      const deploy: Sources.UnitDeploy = {
        operationId,
        state: "deploying",
        undo: false,
        upToDate: false,
        buildId: null,
        commit: null,
        error: null,
        startedAt: DateTime.makeUnsafe("2026-12-01T13:00:00Z"),
        finishedAt: null,
      };
      yield* node.answer(
        `POST ${unitPath("/actions/deploy")}`,
        replyWith(Sources.DeployResult, { unitId, operationId, buildId: null }),
      );
      const play = yield* HtmlPlay.make(Stage, { unitId });
      const named = (name: string) => HtmlLocator.role("button", { name });
      yield* pass(200);

      const edits = yield* Effect.flatMap(UnsavedForms, ({ hold }) =>
        Stream.runDrain(hold(SOURCE_FORM)),
      ).pipe(Effect.forkChild);
      yield* pass(10);
      yield* play
        .expect(Locator.text("Deploy or discard the changes to the source first."))
        .toHaveCount(2);
      yield* Fiber.interrupt(edits);
      yield* pass(10);

      yield* serveSource(testSource({ deploy }));
      yield* play.click(named("Update"));
      yield* pass(400);
      const actions = HtmlLocator.role("group", { name: "Server actions" });
      yield* play.expect(actions).toHaveText(/^Deploying…/u);
      const asked = yield* node.bodiesOf(`POST ${unitPath("/actions/deploy")}`);
      assert.deepStrictEqual(asked, ["{}"]);

      yield* serveSource(
        testSource({
          deploy: { ...deploy, state: "done", upToDate: true, finishedAt: deploy.startedAt },
        }),
      );
      yield* node.rename("survival");
      yield* pass(400);
      yield* play.expect(toast("survival already has the newest image")).toHaveCount(1);
      yield* play.expect(named("Update")).toHaveCount(1);
    }),
  );
});
