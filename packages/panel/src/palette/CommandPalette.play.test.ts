import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Reactivity } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";

import { RetryReads } from "../api/refetch.ts";
import { createHistoryRouter } from "../browser/historyRouter.ts";
import { testHistory } from "../browser/TestHistory.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { Screen, Viewport } from "../ui/Viewport.ts";
import { CommandPalette } from "./CommandPalette.ts";
import type { CommandPaletteItem } from "./CommandPaletteItem.ts";

const items: ReadonlyArray<CommandPaletteItem> = [
  { id: "lobby", group: "Servers", label: "lobby", icon: "server", detail: "Games" },
  { id: "arena", group: "Servers", label: "arena", icon: "server", detail: "Games" },
  { id: "games", group: "Projects", label: "Games", icon: "folder" },
  { id: "settings", group: "Pages", label: "Open settings", icon: "settings" },
];

const StageMessage = UiSchema.TaggedEnum({
  Asked: { open: Schema.Boolean },
  Picked: { id: Schema.String },
});

const StageEvents = UiSchema.TaggedEnum({ Picked: { id: Schema.String } });

const Stage = Html.component({
  name: "Stage",
  props: Schema.Struct({ loading: Schema.Boolean }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: StageMessage,
  events: StageEvents,
}).make({
  init: () => ({ open: false }),
  update: {
    Asked: ($, { open }) => $.set({ open }),
    Picked: ($, { id }) => $.set({ open: false }).emit(StageEvents.Picked({ id })),
  },
  view: (h, { open }) =>
    Viewport(h, {
      props: { initial: "desktop" },
      view: () =>
        h.div(
          h.button.on("click", StageMessage.Asked({ open: true })).children("Find"),
          h.p(open ? "Palette open" : "Palette closed"),
          CommandPalette(h, {
            props: { open, items, loading: h.props.loading },
            onEmit: {
              RequestedOpen: () => StageMessage.Asked({ open: true }),
              RequestedClose: () => StageMessage.Asked({ open: false }),
              Picked: ({ id }) => StageMessage.Picked({ id }),
              Closed: () => undefined,
            },
          }),
        ),
    }),
});

class TabHistory extends Context.Service<TabHistory, ReturnType<typeof testHistory>>()(
  "test/TabHistory",
) {}

const TestTab = Layer.unwrap(
  Effect.sync(() => {
    const history = testHistory("/");
    const router = createHistoryRouter(history.host);
    router.navigate("/settings");
    return Layer.mergeAll(
      Navigation.layer(router),
      RetryReads.layer.pipe(Layer.provide(Reactivity.layer)),
      Layer.succeed(TabHistory, history),
      Layer.succeed(Screen, { shells: Stream.empty, keyboards: Stream.empty, frame: Stream.empty }),
    );
  }),
).pipe(Layer.provideMerge(TestHost.layer()));

const field = HtmlLocator.role("combobox", { name: "Search all organisations" });
const option = (name: RegExp) => HtmlLocator.role("option", { name });
const closed = Locator.text("Palette closed");
const opener = HtmlLocator.role("button", { name: "Find" });

layer(TestTab, { buildPerTest: true })("CommandPalette", (it) => {
  it.effect("opens, narrows, moves and picks from the keyboard alone", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Stage, { loading: false });
      yield* play.press("k", { ctrl: true });
      yield* play.focus(field);
      yield* play.expect(option(/lobby/u)).toHaveAttribute("aria-selected", "true");

      yield* play.type(field, "games");
      yield* play.expect(option(/^Games/u)).toHaveAttribute("aria-selected", "true");
      yield* play.expect(option(/settings/u)).toBeAbsent();

      yield* play.press("ArrowDown");
      yield* play.expect(option(/lobby/u)).toHaveAttribute("aria-selected", "true");
      yield* play.press("ArrowUp");
      yield* play.press("ArrowUp");
      yield* play.press("Enter");
      assert.deepStrictEqual(play.root.emitted, [{ _tag: "Picked", id: "arena" }]);
      yield* play.expect(closed).toExist();
    }),
  );

  it.effect("points the field at the highlighted option", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Stage, { loading: false });
      yield* play.click(opener);
      yield* play.fire(option(/arena/u), "pointermove");
      const list = play.root.get(HtmlLocator.role("listbox"));
      const arena = play.root.get(option(/arena/u));
      yield* play.expect(field).toHaveAttributes({
        "aria-expanded": "true",
        "aria-controls": list.attrs?.["id"] ?? "",
        "aria-activedescendant": arena.attrs?.["id"] ?? "",
      });
      yield* play.click(option(/arena/u));
      assert.deepStrictEqual(play.root.emitted, [{ _tag: "Picked", id: "arena" }]);
    }),
  );

  it.effect("closes on the shortcut and starts empty the next time", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Stage, { loading: false });
      yield* play.click(opener);
      yield* play.type(field, "arena");
      yield* play.press("k", { ctrl: true });
      yield* play.expect(closed).toExist();
      yield* play.click(opener);
      yield* play.expect(field).toHaveValue("");
      yield* play.expect(HtmlLocator.role("option")).toHaveCount(items.length);
    }),
  );

  it.effect("closes on Back and keeps the page", () =>
    Effect.gen(function* () {
      const history = yield* TabHistory;
      const play = yield* HtmlPlay.make(Stage, { loading: false });
      yield* play.click(opener);
      yield* play.expect(field).toExist();
      history.pressBack();
      yield* play.expect(closed).toExist();
      assert.strictEqual(history.path(), "/settings");
    }),
  );

  it.effect("tells an empty result apart from one that is still loading", () =>
    Effect.gen(function* () {
      const settled = yield* HtmlPlay.make(Stage, { loading: false });
      yield* settled.click(opener);
      yield* settled.type(field, "zzz");
      yield* settled.expect(Locator.text("No matching results.")).toExist();
      yield* settled.keydown(field, "Enter");
      assert.isEmpty(settled.root.emitted);

      const loading = yield* HtmlPlay.make(Stage, { loading: true });
      yield* loading.click(opener);
      yield* loading.type(field, "zzz");
      yield* loading.expect(Locator.text("Searching…")).toExist();
    }),
  );
});
