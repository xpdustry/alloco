import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { bodyOf, cursor, testMe, testToken } from "../access/TestAccount.ts";
import { answerReads, refuseRefresh, stageOf } from "../access/TestStage.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { AccountSettingsScreen } from "./AccountSettingsScreen.ts";

const Stage = stageOf((h) => [
  AccountSettingsScreen(h, {
    key: "account",
    props: { me: testMe(["node.read", "members.read"]) },
  }),
]);

const TOKENS = "GET /api/me/tokens";
const row = (name: string) => HtmlLocator.role("link", { name });

layer(PanelTest, { buildPerTest: true })("AccountSettingsScreen", (it) => {
  it.effect("lists tokens and node-wide permissions", () =>
    Effect.gen(function* () {
      yield* answerReads;
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* play.expect(row("laptop")).toHaveCount(1);
      yield* play.expect(row("ci")).toHaveCount(1);
      yield* play.click(HtmlLocator.role("button", { name: "Node access" }));
      yield* pass(20);
      yield* play
        .expect(HtmlLocator.role("heading", { name: "Node-wide permissions" }))
        .toHaveCount(1);
    }),
  );

  it.effect("revokes a token once it is confirmed", () =>
    Effect.gen(function* () {
      const node = yield* answerReads;
      const revoked = "DELETE /api/me/tokens/tok_3rjwbb";
      yield* node.answer(revoked, Effect.succeed({ status: 204, body: "" }));
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* play.click(HtmlLocator.role("button", { name: "Actions for laptop" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Revoke…" }));
      yield* play.expect(HtmlLocator.role("alertdialog")).toHaveAccessibleName("Revoke laptop?");
      const before = yield* node.asked;
      assert.notInclude(before, revoked);
      yield* node.answer(
        TOKENS,
        bodyOf(Access.TokenList, { cursor, tokens: [testToken({ name: "ci" })] }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Revoke token" }));
      yield* pass(100);
      const after = yield* node.asked;
      assert.include(after, revoked);
      yield* play.expect(HtmlLocator.role("alertdialog")).toBeAbsent();
      yield* play.expect(row("laptop")).toBeAbsent();
    }),
  );

  it.effect("keeps the tokens on screen while the node refuses to refresh them", () =>
    Effect.gen(function* () {
      yield* answerReads;
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* refuseRefresh(TOKENS);
      yield* play.expect(Locator.text("Could not refresh your agent tokens")).toHaveCount(1);
      yield* play.expect(row("laptop")).toHaveCount(1);
    }),
  );
});
