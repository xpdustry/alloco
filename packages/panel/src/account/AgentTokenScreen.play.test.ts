import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { bodyOf, orgId, testToken } from "../access/TestAccount.ts";
import { answerReads, stageOf } from "../access/TestStage.ts";
import { refusal } from "../api/TestNode.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { AgentTokenScreen } from "./AgentTokenScreen.ts";

const { id: tokenId } = testToken();

const at = (search: string) =>
  stageOf((h) => [AgentTokenScreen(h, { key: "token", props: { tokenId } })], { search });

const Token = at("");
const Request = at(`?add=console.send:${orgId}&add=files.write:${orgId}&reason=To+fix+the+config`);
const Broken = at("?add=nonsense");

const UPDATE = `PATCH /api/me/tokens/${tokenId}`;
const button = (name: string | RegExp) => HtmlLocator.role("button", { name });

layer(PanelTest, { buildPerTest: true })("AgentTokenScreen", (it) => {
  it.effect("shows a token with its dates and permissions", () =>
    Effect.gen(function* () {
      yield* answerReads;
      const play = yield* HtmlPlay.make(Token, {});
      yield* pass(100);
      yield* play.expect(HtmlLocator.role("heading", { level: 1 })).toHaveText("laptop");
      yield* play.expect(Locator.text("Never used")).toHaveCount(1);
      yield* play.expect(button("Extend")).toHaveCount(1);
    }),
  );

  it.effect("adds only what stays picked, and keeps the request on a refusal", () =>
    Effect.gen(function* () {
      const node = yield* answerReads;
      yield* node.answer(UPDATE, Effect.succeed(refusal(503, "The node is starting")));
      const play = yield* HtmlPlay.make(Request, {});
      yield* pass(100);
      yield* play.expect(Locator.text("“To fix the config”")).toHaveCount(1);
      yield* play.expect(button("Add 4 permissions")).toHaveCount(1);
      yield* play.click(HtmlLocator.role("checkbox", { name: /^Edit files/u }));
      yield* play.expect(button("Add 2 permissions")).toHaveCount(1);

      yield* play.click(button("Add 2 permissions"));
      yield* pass(20);
      yield* play.expect(Locator.text(/temporarily unreachable/u)).toHaveCount(1);

      yield* node.answer(UPDATE, bodyOf(Access.AgentToken, testToken()));
      yield* play.click(button("Add 2 permissions"));
      yield* pass(20);
      const asked = yield* node.asked;
      assert.strictEqual(asked.filter((each) => each === UPDATE).length, 2);
      yield* play.expect(Locator.text("Updated laptop")).toHaveCount(1);
    }),
  );

  it.effect("refuses a link it cannot read", () =>
    Effect.gen(function* () {
      yield* answerReads;
      const play = yield* HtmlPlay.make(Broken, {});
      yield* pass(100);
      yield* play.expect(Locator.text("This permission link is not valid")).toHaveCount(1);
    }),
  );
});
