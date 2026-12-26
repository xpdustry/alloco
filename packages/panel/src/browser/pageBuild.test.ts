import { Access } from "@alloco/contract";
import { assert, layer, onTestFinished, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { bodyOf, testMe } from "../account/shared/TestAccount.ts";
import { LiveEvents } from "../api/LiveEvents.ts";
import { SessionLive } from "../api/SessionLive.ts";
import { TestNode } from "../api/TestNode.ts";
import { Notices } from "../ui/notices.ts";
import { PageBuild } from "./pageBuild.ts";

const RESET = `data: {"type":"reset","data":{"reason":"boot_epoch_mismatch","buildId":"new"}}\n\n`;

const OldPage = Layer.mergeAll(TestNode.layer, Notices.layer, Layer.succeed(PageBuild, "old"));

layer(SessionLive.pipe(Layer.provideMerge(OldPage)), { buildPerTest: true })(
  "a page from an older build",
  (it) => {
    it.effect("reloads at the first reset, and only once if the page stays", () =>
      Effect.gen(function* () {
        const reload = vi.fn();
        vi.stubGlobal("location", { href: "http://node.test/", reload });
        onTestFinished(() => void vi.unstubAllGlobals());
        const node = yield* TestNode;
        yield* node.answer("GET /v1/me", bodyOf(Access.Me, testMe()));
        yield* node.answer("GET /v1/events", Effect.succeed({ status: 200, body: RESET }));
        const { follow } = yield* LiveEvents;
        yield* Effect.forkScoped(Stream.runDrain(follow));
        yield* TestClock.adjust("100 millis").pipe(Effect.repeat({ times: 200 }));
        assert.strictEqual(reload.mock.calls.length, 1);
      }),
    );
  },
);
