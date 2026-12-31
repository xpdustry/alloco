import { assert, layer, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { TestNode } from "../api/TestNode.ts";
import { PanelLive, PanelTest, pass } from "../api/TestPanel.ts";
import { CodeHost } from "../files/FileTextEditor.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { RecipeOrigin } from "../navigation/routes.ts";
import { projectsRecipesLayer } from "../projects/projectsRecipesApi.ts";
import { Toaster } from "../ui/toasts.ts";
import { Viewport } from "../ui/Viewport.ts";
import { RecipeEditorScreen } from "./RecipeEditorScreen.ts";

const StageMessage = UiSchema.TaggedEnum({ Idle: {} });

const Stage = Html.component({
  name: "Stage",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: StageMessage,
})
  .make({
    init: () => ({}),
    update: { Idle: ($) => $.model },
    view: (h) =>
      Viewport(h, {
        props: { initial: "desktop" },
        view: () =>
          Toaster(h, [
            RecipeEditorScreen(h, { key: "editor", props: { origin: RecipeOrigin.Blank() } }),
          ]),
      }),
  })
  .pipe(Component.provide(projectsRecipesLayer.pipe(Layer.provideMerge(PanelLive))));

const yaml =
  "slug: web\nname: Web\nkind: app\nruntime:\n  image: nginx:1.27\n  user: { uid: 1000, gid: 1000 }\n";
const create = HtmlLocator.role("button", { name: "Create recipe" });
const dialog = HtmlLocator.role("alertdialog", { name: "Discard this recipe?" });
const creation = "POST /api/recipes";

const answers = Effect.gen(function* () {
  const node = yield* TestNode;
  yield* node.answer(
    "POST /api/checks",
    Effect.succeed({
      status: 200,
      body: `{"cursor":"boot:1","decisions":[{"status":"allow","reason":null,"missing":[],"extendUrl":null}]}`,
    }),
  );
  yield* node.answer(
    "POST /api/recipe-checks",
    Effect.succeed({ status: 200, body: `{"problems":[]}` }),
  );
  yield* node.answer(
    creation,
    Effect.succeed({
      status: 409,
      body: `{"type":"https://alloco.dev/problems/conflict","status":409,"title":"Conflict","code":"node_disk_full","detail":"The disk is full."}`,
    }),
  );
  return node;
});

layer(PanelTest, { buildPerTest: true })("RecipeEditorScreen", (it) => {
  it.effect("keeps the YAML after a refusal and asks before it is thrown away", () =>
    Effect.gen(function* () {
      const node = yield* answers;
      const { navigate } = yield* Navigation;
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);

      yield* navigate("/settings");
      yield* pass(4);
      yield* play.expect(dialog).toBeAbsent();

      yield* play.click(HtmlLocator.role("button", { name: "YAML" }));
      yield* pass(200);
      yield* play.fireElement(CodeHost, Locator.attr("data-slot", "code-editor"), "edited", {
        text: "slug: [",
      });
      yield* pass(500);
      yield* play
        .expect(HtmlLocator.role("button", { name: "Form" }))
        .toHaveAttribute("aria-disabled", "true");
      yield* play.fireElement(CodeHost, Locator.attr("data-slot", "code-editor"), "edited", {
        text: yaml,
      });
      yield* pass(500);
      yield* play.click(HtmlLocator.role("button", { name: "Review and create" }));
      yield* pass(200);
      yield* play.click(create);
      yield* pass(100);
      yield* play.expect(Locator.text("The disk is full.")).toHaveCount(1);
      assert.include((yield* node.asked).join("\n"), creation);

      yield* navigate("/");
      yield* pass(4);
      yield* play.expect(dialog).toHaveCount(1);
      yield* play.click(
        Locator.inside(dialog, HtmlLocator.role("button", { name: "Keep editing" })),
      );
      yield* pass(100);
      yield* play.expect(dialog).toBeAbsent();
      yield* play.expect(create).toBeEnabled();
    }),
  );

  it.effect("keeps a port's exposure when it is opened again, and offers no HTTP for UDP", () =>
    Effect.gen(function* () {
      vi.stubGlobal("requestAnimationFrame", () => 0);
      vi.stubGlobal("cancelAnimationFrame", () => {});
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      yield* answers;
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
      const chosen = (name: string) =>
        play.expect(button(name)).toHaveAttribute("aria-pressed", "true");
      yield* play.click(button("Add port"));
      yield* pass(100);
      yield* play.type(HtmlLocator.role("textbox", { name: "Number" }), "7777");
      yield* chosen("Public port");
      yield* play.click(button("Private"));
      yield* chosen("Private");
      yield* play.click(button("Domain (HTTP)"));
      yield* chosen("Domain (HTTP)");
      yield* play.click(HtmlLocator.role("combobox", { name: "Protocol" }));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("option", { name: "UDP" }));
      yield* pass(20);
      yield* chosen("Private");
      yield* play.expect(button("Domain (HTTP)")).toBeDisabled();
      yield* play.click(button("Public port"));
      yield* play.click(button("Done"));
      yield* pass(100);
      yield* play.click(button(/^Port game/u));
      yield* pass(100);
      yield* chosen("Public port");
    }),
  );
});
