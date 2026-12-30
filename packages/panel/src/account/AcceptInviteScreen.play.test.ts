import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { at, bodyOf, orgId } from "../access/TestAccount.ts";
import { stageOf } from "../access/TestStage.ts";
import { refusal, TestNode } from "../api/TestNode.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { AcceptInviteScreen } from "./AcceptInviteScreen.ts";

const Invited = stageOf(
  (h) => [AcceptInviteScreen(h, { key: "invite", props: { signedIn: false } })],
  { search: "?code=abc" },
);

const PREVIEW = "GET /api/invites/preview";
const SIGN_UP = "POST /api/invites/accept";
const field = (name: string) => HtmlLocator.role("textbox", { name });
const join = HtmlLocator.role("button", { name: "Create account and join" });

layer(PanelTest, { buildPerTest: true })("AcceptInviteScreen", (it) => {
  it.effect("checks the new account before it sends anything", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* node.answer(
        PREVIEW,
        bodyOf(Access.InvitePreview, {
          organisationName: "Xpdustry",
          roleName: "Viewer",
          scope: Access.orgScope(orgId),
          scopeName: "Xpdustry",
          expiresAt: at("30"),
        }),
      );
      const play = yield* HtmlPlay.make(Invited, {});
      yield* pass(100);
      yield* play.type(field("Username"), "ada");
      yield* play.type(HtmlLocator.label("Password"), "short");
      yield* play.click(join);
      yield* pass(5);
      yield* play.expect(Locator.text("Confirm your password.")).toHaveCount(1);
      const asked = yield* node.asked;
      assert.notInclude(asked, SIGN_UP);
    }),
  );

  it.effect("says when an invite no longer works", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* node.answer(PREVIEW, Effect.succeed(refusal(404, "Not found")));
      const play = yield* HtmlPlay.make(Invited, {});
      yield* pass(100);
      yield* play.expect(Locator.text("This invite link no longer works")).toHaveCount(1);
    }),
  );
});
