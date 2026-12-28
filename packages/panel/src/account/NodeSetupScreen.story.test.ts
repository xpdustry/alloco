import { Errors } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { DropHash } from "../navigation/pageAddress.ts";
import { BootstrapNode } from "./accountCommands.ts";
import { NodeSetupMessage as Message, NodeSetupScreenNoDeps } from "./NodeSetupScreen.ts";

const fill = (field: "username" | "password" | "confirm" | "organisation", value: string) =>
  Message.UpdatedField({ field, value });

const PASSWORD = "correct horse battery";

describe("NodeSetupScreen", () => {
  it.effect("takes the code from the link, and goes back to it only when it is refused", () =>
    Effect.gen(function* () {
      const story = yield* Story.make(NodeSetupScreenNoDeps, {});
      story
        .send(Message.LearnedQuery({ query: { search: "", hash: "#code=abc" } }))
        .expectExact(DropHash)
        .resolve(DropHash, undefined);
      assert.strictEqual(story.model.step, "account");

      story
        .send(fill("username", "ada"))
        .send(fill("password", PASSWORD))
        .send(Message.Submitted());
      assert.strictEqual(story.model.step, "account");
      story.send(fill("confirm", PASSWORD)).send(Message.Submitted());
      assert.strictEqual(story.model.step, "organisation");

      story.send(fill("organisation", "Xpdustry")).send(Message.Submitted());
      assert.deepInclude(story.pending[0]?.command.args, {
        payload: {
          token: "abc",
          username: "ada",
          password: PASSWORD,
          organisationName: "Xpdustry",
          budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
        },
      });
      story.fail(BootstrapNode, Errors.Unauthenticated.make({ detail: "Wrong code" }));
      assert.strictEqual(story.model.problem?.title, "Invalid setup code");
      assert.strictEqual(story.model.draft.password, PASSWORD);
    }),
  );
});
