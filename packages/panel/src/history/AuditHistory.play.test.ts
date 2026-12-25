import { Access, Events, History, Ids } from "@alloco/contract";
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
import { AuditHistory } from "./AuditHistoryScreen.ts";
import { historyLayer } from "./historyApi.ts";
import { agentEntry, entryWith } from "./TestHistoryEntries.ts";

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
          Toaster(h, [AuditHistory(h, { key: "history", props: { scope: "org:org_3rjwbb" } })]),
      }),
  })
  .pipe(
    Component.provide(
      Layer.provideMerge(Layer.mergeAll(historyLayer, operationsLayer, accessLayer), PanelLive),
    ),
  );

const LIST = "GET /v1/history";
const listed = (
  entries: ReadonlyArray<History.HistoryEntry>,
  nextBefore: Ids.HistoryEntryId | null = null,
) => json(History.HistoryPage, { cursor: Events.formatCursor("boot", 1), entries, nextBefore });

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });

const signedIn = Effect.gen(function* () {
  const node = yield* TestNode;
  yield* node.answer("GET /v1/events", Effect.never);
  yield* node.answer("GET /v1/me", Effect.succeed(refusal(403, "Hidden")));
  yield* node.answer(
    "GET /v1/orgs",
    Effect.succeed({ status: 200, body: `{"cursor":"boot:1","organisations":[]}` }),
  );
  yield* node.answer(
    "POST /v1/checks",
    json(Access.CheckResult, {
      cursor: "boot:1",
      decisions: [{ status: "allow", reason: null, missing: [], extendUrl: null }],
    }),
  );
  yield* node.answer(
    "GET /v1/memberships",
    json(Access.MembershipList, {
      cursor: "boot:1",
      roles: [],
      places: [],
      memberships: [
        {
          id: Ids.MembershipId.make("mem_3rjwbb"),
          person: { id: Ids.PersonId.make("per_3rjwbb"), username: "alice", disabled: false },
          roleId: Ids.RoleId.make("rol_3rjwbb"),
          scope: "org:org_3rjwbb",
          createdAt: AT,
        },
      ],
    }),
  );
  return node;
});

layer(PanelTest, { buildPerTest: true })("AuditHistory", (it) => {
  it.effect("keeps a group open while older entries join it", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      const newest = [agentEntry("aaaaaa", "01:09:00"), agentEntry("bbbbbb", "01:08:00")];
      yield* node.answer(LIST, listed(newest, newest[1]?.id));
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* play.click(button(/Ran 2\+ commands in/u));
      yield* pass(20);
      yield* node.answer(
        LIST,
        listed([
          agentEntry("cccccc", "01:07:00", { detail: { program: "cat", args: 2 } }),
          entryWith("dddddd", { verb: "project.renamed", unitId: null, detail: { to: "arena" } }),
        ]),
      );
      yield* play.click(button("Load more"));
      yield* pass(60);
      yield* play.expect(button(/Ran 3 commands in/u)).toHaveAttribute("aria-expanded", "true");
      yield* play.expect(Locator.text("cat (2 arguments)")).toHaveCount(1);
      yield* play.expect(button("Load more")).toBeAbsent();
      yield* play
        .expect(HtmlLocator.role("region", { name: "Activity" }))
        .toHaveText(/Renamed the project to arena/u);
    }),
  );

  it.effect("filters by person and event type, and clears the filters", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      yield* node.answer(LIST, listed([entryWith("aaaaaa")]));
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(150);
      const feed = HtmlLocator.role("region", { name: "Activity" });
      yield* play.expect(feed).toHaveText(/Requested start of/u);
      yield* play.click(button("Filters"));
      yield* pass(20);
      yield* node.answer(LIST, listed([]));
      yield* play.click(HtmlLocator.role("combobox", { name: "Person" }));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("option", { name: "alice" }));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("combobox", { name: "Event type" }));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("option", { name: "Problems" }));
      yield* pass(20);
      yield* pass(60);
      yield* play.expect(Locator.text("No matching activity")).toHaveCount(1);
      yield* node.answer(LIST, listed([entryWith("aaaaaa")]));
      yield* play.click(button("Clear filters"));
      yield* pass(60);
      yield* play.expect(feed).toHaveText(/Requested start of/u);
    }),
  );

  it.effect("searches once typing pauses", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      yield* node.answer(LIST, listed([entryWith("aaaaaa")]));
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(150);
      const reads = Effect.map(
        node.asked,
        (asked) => asked.filter((each) => each.startsWith(LIST)).length,
      );
      const before = yield* reads;
      const search = HtmlLocator.role("textbox", { name: "Search activity" });
      yield* play.type(search, "ali");
      yield* pass(20);
      yield* play.type(search, "alice");
      yield* pass(20);
      const whileTyping = yield* reads;
      assert.strictEqual(whileTyping, before);
      yield* pass(40);
      const afterPause = yield* reads;
      assert.strictEqual(afterPause, before + 1);
    }),
  );
});
