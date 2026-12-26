import { System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { at, bodyOf } from "../account/shared/TestAccount.ts";
import { refusal, TestNode } from "../api/TestNode.ts";
import { PanelLive, PanelTest } from "../api/TestPanel.ts";
import { FollowSystemUpdate, FollowSystemUpdateLive } from "./followSystemUpdate.ts";
import type { FollowedUpdate, UpdateProgress } from "./updateProgress.ts";

const followed: FollowedUpdate = {
  updateId: "u2",
  kind: "restart",
  targetVersion: "1.0.0",
  fromVersion: "1.0.0",
};

const done = bodyOf(System.SystemUpdateStatus, {
  version: "1.0.0",
  supported: true,
  unsupportedReason: null,
  hostCommands: null,
  inProgress: false,
  needsRecovery: false,
  record: {
    updateId: "u2",
    kind: "restart",
    stage: "done",
    targetVersion: "1.0.0",
    failure: null,
    updatedAt: at("01"),
  },
  available: null,
});

const seconds = (times: number) => TestClock.adjust("1 second").pipe(Effect.repeat({ times }));

layer(FollowSystemUpdateLive.pipe(Layer.provideMerge(PanelLive), Layer.provideMerge(PanelTest)), {
  buildPerTest: true,
})("FollowSystemUpdate", (it) => {
  it.effect("still sees a restart end after it has taken too long", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* node.answer("GET /v1/ready", Effect.succeed(refusal(503, "Down")));
      yield* node.answer("GET /v1/system/update", Effect.succeed(refusal(503, "Down")));
      const seen = yield* Ref.make<UpdateProgress["_tag"] | null>(null);
      yield* FollowSystemUpdate.changes(followed).pipe(
        Stream.runForEach((result) =>
          AsyncResult.isSuccess(result) ? Ref.set(seen, result.value._tag) : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* seconds(185);
      const late = yield* Ref.get(seen);
      assert.strictEqual(late, "TimedOut");
      yield* node.answer("GET /v1/system/update", done);
      yield* seconds(5);
      const ended = yield* Ref.get(seen);
      assert.strictEqual(ended, "Done");
    }),
  );
});
