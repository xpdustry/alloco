import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";

import { LatestReadings } from "../api/LiveReadings.ts";
import { ServerClient } from "../api/ServerApi.ts";
import { SendConsoleCommand } from "../api/serverCommands.ts";
import { SessionLive } from "../api/SessionLive.ts";
import { TestNode } from "../api/TestNode.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { unitWith } from "../api/TestUnits.ts";
import { button, stageOf, textbox, unitPath } from "../server/settings/TestUnitSections.ts";
import { CommandBar as CommandBarNoDeps } from "./CommandBar.ts";

const unitId = unitWith().id;
const command = textbox("Command");

const CommandBar = CommandBarNoDeps.pipe(
  Component.provide(SendConsoleCommand.layerLasting.pipe(Layer.provide(ServerClient.layer))),
);

const Session = stageOf((h) => [
  CommandBar(h, {
    key: "command",
    props: {
      unitId,
      running: true,
      connected: true,
      checking: false,
      refusal: null,
      phone: true,
      chips: [],
    },
    onEmit: { Sent: () => undefined },
  }),
]);

const session = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(Session, { unitId });
  yield* pass(20);
  return play;
});

layer(PanelTest, { buildPerTest: true })("CommandBar", (it) => {
  it.effect("starts the next account without the drafts or commands of the one before", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* node.answer(
        `POST ${unitPath("/console/commands")}`,
        Effect.succeed({ status: 200, body: `{"seq":1}` }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const play = yield* session;
          yield* play.type(command, "login hunter2");
          yield* play.click(button("Send"));
          yield* pass(20);
          yield* play.type(command, "say half a secret");
          yield* pass(5);
          yield* play.expect(command).toHaveValue("say half a secret");
        }),
      );
      const play = yield* session;
      yield* play.expect(command).toHaveValue("");
      yield* play.focus(command);
      yield* play.expect(HtmlLocator.role("toolbar")).toBeAbsent();
    }),
  );

  it.effect("starts the next account without the readings of the one before", () =>
    Effect.gen(function* () {
      const held = Layer.build(SessionLive).pipe(
        Effect.map(Context.get(LatestReadings)),
        Effect.scoped,
      );
      const sample = {
        runId: Ids.RunId.make("run_3rjwbb"),
        cpuCores: 1,
        memoryBytes: 1,
        rxBytesTotal: 0,
        txBytesTotal: 0,
        sampledAt: DateTime.makeUnsafe("2026-12-01T12:00:00Z"),
        rate: null,
      };
      const first = yield* held;
      MutableRef.set(first, new Map([[unitId, sample]]));
      const next = yield* held;
      assert.strictEqual(MutableRef.get(next).size, 0);
    }),
  );
});
