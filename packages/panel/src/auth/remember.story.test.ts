import { Access, Ids } from "@alloco/contract";
import { afterEach, assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpApiClientError } from "effect/http-api";
import { Story } from "effect/ui/testing";

import {
  AcceptInviteMessage as Message,
  AcceptInviteScreenNoDeps,
} from "../account/AcceptInviteScreen.ts";
import { SignUpWithInvite } from "../account/accountCommands.ts";
import { at, orgId, personId } from "../account/shared/TestAccount.ts";
import { SignIn } from "../api/session.ts";
import { KeepChoice } from "../browser/localChoices.ts";
import { SignInPage } from "./SignInPage.ts";

const storing = (getItem: () => string | null) => vi.stubGlobal("localStorage", { getItem });

const expectStart = (remember: boolean) =>
  Effect.map(Story.make(SignInPage, {}), ({ model }) =>
    assert.strictEqual(model.remember, remember),
  );

describe("Remember me", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.effect("starts on the choice kept on the device, ticked when there is none", () =>
    Effect.gen(function* () {
      storing(() => "off");
      yield* expectStart(false);
      storing(() => "on");
      yield* expectStart(true);
      storing(() => null);
      yield* expectStart(true);
    }),
  );

  it.effect("starts on the shorter session when the kept choice cannot be read", () =>
    Effect.gen(function* () {
      storing(() => {
        throw new Error("storage is off");
      });
      yield* expectStart(false);
    }),
  );

  it.effect("signs in after an invite as it was submitted", () =>
    Effect.gen(function* () {
      storing(() => "on");
      const story = yield* Story.make(AcceptInviteScreenNoDeps, { signedIn: false });
      const PASSWORD = "correct horse battery";
      story
        .send(Message.LearnedQuery({ query: { search: "?code=abc", hash: "" } }))
        .keepPending("invite")
        .send(Message.UpdatedField({ field: "username", value: "ada" }))
        .send(Message.UpdatedField({ field: "password", value: PASSWORD }))
        .send(Message.UpdatedField({ field: "confirm", value: PASSWORD }))
        .send(Message.ToggledRemember({ remember: false }))
        .resolve(KeepChoice, undefined)
        .send(Message.Submitted())
        .keepPending(SignUpWithInvite)
        .send(Message.ToggledRemember({ remember: true }));
      story.resolve(SignUpWithInvite, {
        id: Ids.MembershipId.make("mem_3rjwbb"),
        person: { id: personId, username: "ada", disabled: false },
        roleId: Access.VIEWER_ROLE_ID,
        scope: Access.orgScope(orgId),
        createdAt: at("01"),
      });
      assert.deepNestedPropertyVal(story.pending[0]?.command.args, "payload.remember", false);
      story.fail(SignIn, HttpApiClientError.HttpApiClientError.make({ kind: "TransportError" }));
    }),
  );
});
