import { SessionEndpoints } from "@alloco/contract";
import { assert, it, onTestFinished, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { bodyOf, testMe } from "../account/shared/TestAccount.ts";
import { LiveEvents } from "../api/LiveEvents.ts";
import { SessionLive } from "../api/SessionLive.ts";
import { TestNode } from "../api/TestNode.ts";
import { TestNavigation } from "../api/TestPanel.ts";
import { Notices } from "../ui/notices.ts";
import { PageBuild } from "./pageBuild.ts";

const resetOf = (buildId: string) =>
  `data: {"type":"reset","data":{"reason":"boot_epoch_mismatch","buildId":"${buildId}"}}\n\n`;

const stubBrowser = () => {
  const kept = new Map<string, string>();
  const reload = vi.fn();
  vi.stubGlobal("location", { href: "http://node.test/", reload });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  });
  onTestFinished(() => void vi.unstubAllGlobals());
  return reload;
};

const visit = Effect.fn("visit")(function* (events: string) {
  const node = yield* TestNode;
  yield* node.answer("GET /v1/me", bodyOf(SessionEndpoints.MeSnapshot, testMe()));
  yield* node.answer("GET /v1/events", Effect.succeed({ status: 200, body: resetOf(events) }));
  const said: Array<string | undefined> = [];
  const { posted } = yield* Notices;
  yield* Effect.forkScoped(
    Stream.runForEach(posted, ({ toast }) => Effect.sync(() => said.push(toast.title))),
  );
  const { follow } = yield* LiveEvents;
  yield* Effect.forkScoped(Stream.runDrain(follow));
  yield* TestClock.adjust("100 millis").pipe(Effect.repeat({ times: 200 }));
  return said;
});

/** Loads the page of `build` with the events of a node of build `events`, and collects what it says. */
const load = (build: string, events: string) => {
  const page = Layer.mergeAll(
    TestNode.layer,
    Notices.layer,
    TestNavigation,
    Layer.succeed(PageBuild, build),
  );
  return Layer.build(SessionLive.pipe(Layer.provideMerge(page))).pipe(
    Effect.flatMap((context) => Effect.provideContext(visit(events), context)),
    Effect.scoped,
  );
};

it.effect("a page from an older build reloads once, then offers to", () =>
  Effect.gen(function* () {
    const reload = stubBrowser();
    const first = yield* load("old", "new");
    assert.deepStrictEqual(first, []);
    assert.strictEqual(reload.mock.calls.length, 1);

    const stale = yield* load("old", "new");
    assert.deepStrictEqual(stale, ["This page is from before the update"]);
    assert.strictEqual(reload.mock.calls.length, 1);

    yield* load("new", "newer");
    assert.strictEqual(reload.mock.calls.length, 2);
  }),
);

it.effect("a page and events that keep swapping builds do not reload for ever", () =>
  Effect.gen(function* () {
    const reload = stubBrowser();
    for (let round = 0; round < 3; round += 1) {
      yield* load("a", "b");
      yield* load("b", "a");
    }
    assert.strictEqual(reload.mock.calls.length, 2);
  }),
);
