/**
 * The managed gateway comes back serving alloco's config from what a VM snapshot or a stuck Caddy
 * leaves behind, with nobody asking: a paused container is unpaused, and one whose admin socket
 * has answered nothing for two minutes is restarted, said so on Node › System.
 */
import { assert, layer } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { Engine } from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";
import { CaddyContainer } from "#gateway/CaddyContainer.ts";
import { CaddySync, stateOf } from "#gateway/CaddySync.ts";
import { FakeCaddyControl } from "#gateway/FakeCaddy.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestSystem from "./TestSystem.ts";

const GATEWAY_IMAGE = "alloco/gateway@sha256:1111";

/** Runs `test` on a node managing its gateway, kept running for the test's scope. */
const managed = Effect.fn("GatewayRecoveryTest.managed")(function* <A, E, R>(
  test: Effect.Effect<A, E, R>,
) {
  const dir = yield* TestStore.dataDir;
  const control = yield* FakeEngineControl;
  yield* control.addImage(GATEWAY_IMAGE);
  return yield* Effect.gen(function* () {
    const caddyContainer = yield* CaddyContainer;
    const caddy = yield* FakeCaddyControl;
    // The new container's Caddy starts with no config of its own.
    yield* caddy.restart;
    yield* caddyContainer.keepRunning;
    const running = yield* caddyContainer.ensureRunning;
    assert.strictEqual(running.state, "running");
    return yield* test;
  }).pipe(
    Effect.scoped,
    Effect.provide(
      TestSystem.layer({
        gateway: {
          image: GATEWAY_IMAGE,
          adminSocket: `${dir}/gateway/admin.sock`,
          logDir: `${dir}/logs`,
        },
      }),
    ),
  );
});

const gatewayId = Effect.gen(function* () {
  const engine = yield* Engine;
  const [container] = yield* engine.listContainers({ [Label.kind]: "gateway" });
  if (container === undefined) return yield* Effect.die("no gateway container");
  return container.id;
});

/** Lets every woken fiber run until `done` holds of the Caddy sync's status. */
const driverUntil = (done: (status: Effect.Success<CaddySync["Service"]["status"]>) => boolean) =>
  Effect.flatMap(CaddySync, (caddySync) =>
    Effect.yieldNow.pipe(
      Effect.andThen(caddySync.status),
      Effect.repeat({ times: 200, until: done }),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("gateway recovery", (it) => {
  it.effect("unpauses a gateway a snapshot left paused, and checks its config again", () =>
    TestLifecycle.world(() =>
      managed(
        Effect.gen(function* () {
          const caddyContainer = yield* CaddyContainer;
          const engine = yield* Engine;
          const caddy = yield* FakeCaddyControl;
          const id = yield* gatewayId;
          yield* engine.pauseContainer(id);
          const paused = yield* caddyContainer.status;
          assert.strictEqual(paused.state, "paused");
          // Frozen, its admin socket answers nothing.
          yield* caddy.setUnresponsive(true);
          yield* TestClock.adjust("30 seconds");
          yield* caddy.setUnresponsive(false);
          const back = yield* Effect.yieldNow.pipe(
            Effect.andThen(caddyContainer.status),
            Effect.repeat({ times: 200, until: (status) => status.state === "running" }),
          );
          assert.strictEqual(back.state, "running");
          assert.isNull(back.lastRestart, "unpaused, not restarted");
          yield* TestClock.adjust("30 seconds");
          const synced = yield* driverUntil((status) => stateOf(status) === "synced");
          assert.strictEqual(stateOf(synced), "synced");
        }),
      ),
    ),
  );

  it.effect(
    "restarts a running gateway whose admin socket stopped answering, once, and says so",
    () =>
      TestLifecycle.world(() =>
        managed(
          Effect.gen(function* () {
            const caddyContainer = yield* CaddyContainer;
            const caddy = yield* FakeCaddyControl;
            const restartsBefore = yield* caddy.restarts;
            yield* caddy.setUnresponsive(true);
            // Under two minutes of silence: reported, not acted on.
            yield* TestClock.adjust("90 seconds");
            const quiet = yield* driverUntil((status) => status.unreachableSince !== null);
            assert.strictEqual(stateOf(quiet), "unreachable");
            assert.isNull((yield* caddyContainer.status).lastRestart);
            const restarts3 = yield* caddy.restarts;
            assert.strictEqual(restarts3, restartsBefore);

            // Past two minutes, the next look restarts it: the container's start is Caddy's.
            const engine = yield* Engine;
            const starts = yield* engine.events({
              type: ["container"],
              event: ["start"],
              labels: { [Label.kind]: "gateway" },
            });
            yield* Effect.forkScoped(Stream.runForEach(starts, () => caddy.restart));
            // The restart waits out the hung call in flight, then the pass after it converges.
            const synced = yield* TestClock.adjust("10 seconds").pipe(
              Effect.andThen(driverUntil((status) => stateOf(status) === "synced")),
              Effect.repeat({ times: 30, until: (status) => stateOf(status) === "synced" }),
            );
            assert.strictEqual(stateOf(synced), "synced");
            const restarted = yield* caddyContainer.status;
            assert.strictEqual(restarted.state, "running");
            const since = DateTime.formatIso(DateTime.makeUnsafe(quiet.unreachableSince ?? 0));
            assert.strictEqual(
              restarted.lastRestart?.reason,
              `its admin socket answered nothing since ${since}`,
            );
            const restarts2 = yield* caddy.restarts;
            assert.strictEqual(restarts2, restartsBefore + 1);

            // Answering again, it is left alone.
            yield* TestClock.adjust("5 minutes");
            const restarts = yield* caddy.restarts;
            assert.strictEqual(restarts, restartsBefore + 1);
          }),
        ),
      ),
  );
});
