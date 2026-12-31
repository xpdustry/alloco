import { Catalog, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { refusal, TestNode } from "../api/TestNode.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import {
  button,
  menuitem,
  recipeUnit,
  replyJson,
  replyWith,
  sentWith,
  serveVariables,
  stageOf,
  staleRevision,
  testVariable,
  textbox,
  timesAsked,
  toast,
  unitPath,
  words,
} from "../server/settings/TestUnitSections.ts";
import { UnitVariablesPanel } from "./VariablesPanel.ts";

const Stage = stageOf((h, unitId) => [
  UnitVariablesPanel(h, { props: { owner: { kind: "unit", id: unitId } } }),
]);

const unit = recipeUnit();
const own = [
  testVariable(),
  testVariable({
    id: Ids.VariableId.make("var_4rjwbb"),
    key: "API_TOKEN",
    kind: "secret",
    value: null,
  }),
];
const inherited = [testVariable({ id: Ids.VariableId.make("var_5rjwbb"), key: "REGION" })];

const opened = Effect.gen(function* () {
  yield* serveVariables(unit, {
    own,
    inherited,
    builtins: [{ key: "ALLOCO_ORG", value: "acme", overridden: false, fixed: false }],
  });
  const play = yield* HtmlPlay.make(Stage, { unitId: unit.id });
  yield* pass(300);
  return play;
});

const cell = (text: string) => words(text).pipe(Locator.inside(HtmlLocator.role("cell")));
const slots = HtmlLocator.role("spinbutton", { name: "Value" });

layer(PanelTest, { buildPerTest: true })("UnitVariablesPanel", (it) => {
  it.effect("keeps a new variable through a 503", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* opened;
      yield* play.click(button("Add variable"));
      yield* pass(100);
      yield* play.type(textbox("Name"), "MOTD");
      yield* play
        .expect(words("This server already has a variable with this name."))
        .toHaveCount(1);
      yield* play.type(textbox("Name"), "SLOTS");
      yield* play.type(slots, "90");
      yield* play.expect(words("SLOTS must be between 1 and 64.")).toHaveCount(1);
      yield* play.type(slots, "20");

      const edit = `POST ${unitPath("/variables")}`;
      yield* node.answer(edit, Effect.succeed(refusal(503, "Node restarting")));
      yield* play.click(button("Add"));
      yield* pass(40);
      yield* play.expect(HtmlLocator.role("alert")).toHaveCount(1);
      yield* play.expect(slots).toHaveValue("20");

      yield* node.answer(edit, replyWith(Schema.Array(Catalog.Variable), own));
      yield* play.click(button("Add"));
      yield* pass(100);
      yield* play.expect(slots).toBeAbsent();
      yield* play.expect(toast("SLOTS saved")).toHaveCount(1);
    }),
  );

  it.effect("says that a secret changed while its new value was typed", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* opened;
      yield* play.click(button("Actions for API_TOKEN"));
      yield* play.click(menuitem("Replace…"));
      yield* pass(100);
      yield* play.type(HtmlLocator.label("New secret value"), "mine");
      yield* serveVariables(unit, {
        own: own.map((variable) => ({ ...variable, revision: variable.revision + 1 })),
        inherited,
        builtins: [],
      });
      yield* node.changedOnNode("variables");
      yield* pass(60, "50 millis");
      yield* play.expect(words("API_TOKEN changed")).toHaveCount(1);
      yield* play
        .expect(words("The current value is secret. Save to replace it with your value."))
        .toHaveCount(1);
      yield* play.expect(button("Save")).toBeEnabled();
    }),
  );

  it.effect("shows a secret only while it is revealed", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* opened;
      yield* node.answer(
        `POST ${unitPath("/variables/API_TOKEN/reveal")}`,
        replyWith(Catalog.RevealedSecret, { value: "s3cret" }),
      );
      yield* play.expect(words("s3cret")).toBeAbsent();
      yield* play.click(button("Reveal API_TOKEN"));
      yield* pass(40);
      yield* play.expect(words("s3cret")).toHaveCount(1);
      yield* play.click(button("Hide API_TOKEN"));
      yield* play.expect(words("s3cret")).toBeAbsent();
    }),
  );

  it.effect("filters by source and overrides a project value", () =>
    Effect.gen(function* () {
      const play = yield* opened;
      yield* play.expect(words("ALLOCO_ORG")).toHaveCount(1);
      yield* play.click(button("Filter variables, All"));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: /^Project/u }));
      yield* pass(20);
      yield* play.expect(words("MOTD")).toBeAbsent();
      yield* play.click(button("Actions for REGION"));
      yield* play.click(menuitem("Override…"));
      yield* pass(100);
      yield* play.expect(textbox("Value")).toHaveValue("hello");
      yield* play.expect(button("Override")).toBeEnabled();
    }),
  );

  it.effect("saves once however often Save is pressed, never over a change made meanwhile", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* opened;
      const edit = `POST ${unitPath("/variables")}`;
      const release = yield* Deferred.make<void>();
      yield* node.answer(
        edit,
        Deferred.await(release).pipe(Effect.andThen(replyJson(staleRevision, 409))),
      );
      yield* play.click(button("Actions for MOTD"));
      yield* play.click(menuitem("Edit…"));
      yield* pass(100);
      yield* play.type(textbox("Value"), "mine");
      yield* play.click(button("Save"));
      yield* play.fire(HtmlLocator.role("button", { name: /Save/u }), "click", {});
      yield* play.expectIgnored();
      yield* pass(20);
      const first = yield* timesAsked(edit);
      assert.strictEqual(first, 1);

      const theirs = testVariable({ value: "theirs", revision: 3 });
      yield* serveVariables(unit, { own: [theirs], inherited });
      yield* Deferred.succeed(release, undefined);
      yield* pass(100);
      yield* play.expect(words("MOTD changed")).toHaveCount(1);
      yield* play.expect(Locator.text(/^Current value: theirs\./u)).toHaveCount(1);
      const still = yield* timesAsked(edit);
      assert.strictEqual(still, 1);

      yield* node.answer(edit, replyWith(Schema.Array(Catalog.Variable), own));
      yield* play.click(button("Save"));
      yield* pass(100);
      yield* play.expect(textbox("Value")).toBeAbsent();
      const sent = yield* sentWith(edit);
      assert.deepEqual(sent, [
        { edits: [{ op: "set", key: "MOTD", kind: "value", value: "mine", revision: 2 }] },
        { edits: [{ op: "set", key: "MOTD", kind: "value", value: "mine", revision: 3 }] },
      ]);
    }),
  );

  it.effect("overrides a project secret and goes back to it without revealing it", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const secret = testVariable({ key: "API_KEY", kind: "secret", value: null });
      const override = { ...secret, id: Ids.VariableId.make("var_6rjwbb"), revision: 7 };
      const edit = `POST ${unitPath("/variables")}`;
      yield* serveVariables(unit, { own: [], inherited: [secret] });
      const play = yield* HtmlPlay.make(Stage, { unitId: unit.id });
      yield* pass(300);

      yield* play.click(button("Actions for API_KEY"));
      yield* play.click(menuitem("Override…"));
      yield* pass(100);
      const input = HtmlLocator.label("Value");
      yield* play.expect(input).toHaveAttribute("type", "password");
      yield* play.expect(input).toHaveValue("");
      yield* play.expect(HtmlLocator.role("checkbox", { name: /Secret/u })).toBeChecked();
      yield* play.type(input, "server fixture");
      yield* node.answer(edit, replyWith(Schema.Array(Catalog.Variable), [override]));
      yield* serveVariables(unit, { own: [override], inherited: [secret] });
      yield* play.click(button("Override"));
      yield* pass(100);
      yield* play.expect(cell("Override")).toHaveCount(1);

      yield* node.answer(edit, replyWith(Schema.Array(Catalog.Variable), []));
      yield* play.click(button("Actions for API_KEY"));
      yield* play.click(menuitem("Use project value…"));
      yield* pass(100);
      yield* serveVariables(unit, { own: [], inherited: [secret] });
      yield* play.click(button("Remove override"));
      yield* pass(100);
      yield* play.expect(cell("Project")).toHaveCount(1);
      yield* play.expect(cell("Override")).toBeAbsent();

      const sent = yield* sentWith(edit);
      assert.deepEqual(sent, [
        {
          edits: [
            { op: "set", key: "API_KEY", kind: "secret", value: "server fixture", revision: null },
          ],
        },
        { edits: [{ op: "remove", key: "API_KEY", revision: 7 }] },
      ]);
      const asked = yield* node.asked;
      assert.notInclude(asked.join("\n"), "/reveal");
    }),
  );
});
