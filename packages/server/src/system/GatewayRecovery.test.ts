/**
 * The managed gateway comes back serving alloco's config from what a VM snapshot or a stuck Caddy
 * leaves behind, with nobody asking: a paused container is unpaused, and one whose admin socket
 * has answered nothing for two minutes is restarted, said so on Node › System. Three restarts that
 * do not bring the socket back and alloco leaves the serving gateway be until someone asks.
 */
import { MiB } from "@alloco/core/http/BoundedBody.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as GatewayConfig from "#domains/CaddyConfig.ts";
import { CaddyContainer } from "#domains/CaddyContainer.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import { FakeCaddyControl } from "#domains/FakeCaddy.ts";
import { stateOf } from "#domains/GatewayStatus.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import * as Readiness from "#units/UnitReadinessTracker.ts";

import { recordApplied } from "./NodeSettings.ts";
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
          logDir: `${dir}/gateway-logs`,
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

/** Restart times seen on the gateway's status, and a way to let `count` minutes go by watching them. */
const watchRestarts = Effect.gen(function* () {
  const caddyContainer = yield* CaddyContainer;
  const restartedAt = yield* Ref.make<ReadonlyArray<number>>([]);
  const look = Effect.flatMap(caddyContainer.status, ({ lastRestart }) =>
    Ref.update(restartedAt, (all) => {
      const at = lastRestart === null ? null : DateTime.toEpochMillis(lastRestart.at);
      return at === null || all.includes(at) ? all : [...all, at];
    }),
  );
  const minutes = (count: number) =>
    Effect.repeat(
      TestClock.adjust("10 seconds").pipe(
        Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 50 })),
        Effect.andThen(look),
      ),
      { times: count * 6 - 1 },
    );
  return { restarts: Ref.get(restartedAt), minutes };
});

/** What `recordApplied` wrote: `null` until a boot's gateway runs to its spec with its config. */
const appliedRecord = ReadDb.use((db) =>
  db.read(
    ReadSql.use((sql) =>
      Effect.map(
        sql<{
          readonly applied: string | null;
        }>`SELECT node_applied_json AS applied FROM installation`,
        (rows) => rows[0]?.applied ?? null,
      ),
    ),
  ),
);

/** Lets `recordApplied` look a few times more. */
const recordLooks = Effect.repeat(
  TestClock.adjust("2 seconds").pipe(Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 50 }))),
  { times: 4 },
);

/** A node whose gateway checks Caddy every 30 seconds, as a real one does: recovery hangs off it. */
const onGateway = <A, E, R>(test: (world: TestLifecycle.World) => Effect.Effect<A, E, R>) =>
  TestLifecycle.world(test, { checkEvery: Duration.seconds(30) });

layer(TestStore.platform, { buildPerTest: true })("gateway recovery", (it) => {
  it.effect(
    "is not ready while an older gateway still serves, as a stalled replacement leaves it",
    () =>
      onGateway(() =>
        Effect.gen(function* () {
          const dir = yield* TestStore.dataDir;
          const control = yield* FakeEngineControl;
          yield* control.addImage(GATEWAY_IMAGE);
          const options = {
            image: GATEWAY_IMAGE,
            adminSocket: `${dir}/gateway/admin.sock`,
            logDir: `${dir}/gateway-logs`,
          };
          // The gateway the node ran before its restart, with the limits it had then.
          yield* Effect.flatMap(CaddyContainer, (before) => before.ensureRunning).pipe(
            Effect.provide(
              TestSystem.layer({
                gateway: { ...options, resources: { cpuMillis: 1000, memoryBytes: 512 * MiB } },
              }),
            ),
          );
          yield* Effect.gen(function* () {
            const caddyContainer = yield* CaddyContainer;
            const caddySync = yield* CaddySync;
            // It answers the same admin socket, so it takes the restarted node's config.
            yield* caddySync.resync;
            const synced = yield* caddySync.status;
            assert.isNotNull(synced.appliedRevision);
            const stale = (yield* caddyContainer.observe).current;
            assert.isFalse(stale);
            const [, , waiting] = yield* Readiness.check;
            assert.deepStrictEqual(waiting, {
              name: "gateway",
              ready: false,
              detail: "An older gateway container still serves; alloco is replacing it",
            });

            yield* caddyContainer.ensureRunning;
            const replaced = (yield* caddyContainer.observe).current;
            assert.isTrue(replaced);
            const [, , ready] = yield* Readiness.check;
            assert.isTrue(ready?.ready, ready?.detail);
          }).pipe(
            Effect.provide(
              TestSystem.layer({
                gateway: { ...options, resources: { cpuMillis: 2000, memoryBytes: 1024 * MiB } },
              }),
            ),
          );
        }),
      ),
  );

  it.effect(
    "is not ready on a replacement whose Caddy was never read, though the old one took the config",
    () =>
      onGateway(() =>
        Effect.gen(function* () {
          const dir = yield* TestStore.dataDir;
          const control = yield* FakeEngineControl;
          yield* control.addImage(GATEWAY_IMAGE);
          const options = {
            image: GATEWAY_IMAGE,
            adminSocket: `${dir}/gateway/admin.sock`,
            logDir: `${dir}/gateway-logs`,
          };
          yield* Effect.flatMap(CaddyContainer, (before) => before.ensureRunning).pipe(
            Effect.provide(
              TestSystem.layer({
                gateway: { ...options, resources: { cpuMillis: 1000, memoryBytes: 512 * MiB } },
              }),
            ),
          );
          yield* Effect.gen(function* () {
            const caddyContainer = yield* CaddyContainer;
            const caddySync = yield* CaddySync;
            const caddy = yield* FakeCaddyControl;
            yield* recordApplied;
            // The old gateway takes the restarted node's config...
            yield* caddySync.resync;
            assert.isNotNull((yield* caddySync.status).appliedRevision);
            // ...then its replacement comes up with none, its admin socket answering nothing.
            yield* caddy.restart;
            yield* caddy.setOffline(true);
            yield* caddyContainer.ensureRunning;
            const runsToSpec = (yield* caddyContainer.observe).current;
            assert.isTrue(runsToSpec);
            const unread = yield* caddyContainer.serving;
            assert.isFalse(unread);
            const [, , silent] = yield* Readiness.check;
            assert.isFalse(silent?.ready, silent?.detail);
            yield* recordLooks;
            const notYet = yield* appliedRecord;
            assert.isNull(notYet);

            // Read once it answers, it is this node's gateway.
            yield* caddy.setOffline(false);
            yield* caddySync.resync;
            const read = yield* caddyContainer.serving;
            assert.isTrue(read);
            const [, , ready] = yield* Readiness.check;
            assert.isTrue(ready?.ready, ready?.detail);
            yield* recordLooks;
            const recorded = yield* appliedRecord;
            assert.isNotNull(recorded);
          }).pipe(
            Effect.scoped,
            Effect.provide(
              TestSystem.layer({
                gateway: { ...options, resources: { cpuMillis: 2000, memoryBytes: 1024 * MiB } },
              }),
            ),
          );
        }),
      ),
  );

  it.effect("forgets an earlier config read on first observation after an engine restart", () =>
    onGateway(() =>
      Effect.gen(function* () {
        const dir = yield* TestStore.dataDir;
        const control = yield* FakeEngineControl;
        yield* control.addImage(GATEWAY_IMAGE);
        const options = {
          image: GATEWAY_IMAGE,
          adminSocket: `${dir}/gateway/admin.sock`,
          logDir: `${dir}/gateway-logs`,
        };
        yield* Effect.flatMap(CaddyContainer, (before) => before.ensureRunning).pipe(
          Effect.provide(
            TestSystem.layer({
              gateway: { ...options, resources: { cpuMillis: 2000, memoryBytes: 1024 * MiB } },
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const caddy = yield* FakeCaddyControl;
          yield* caddySync.resync;
          assert.isNotNull((yield* caddySync.status).appliedRevision);
          yield* caddy.restart;
          yield* caddy.setOffline(true);
          yield* TestClock.adjust("1 second");
          const id = yield* gatewayId;
          yield* control.restart(id);
          yield* recordApplied;
          yield* recordLooks;
          const [, , result] = yield* Readiness.check;
          const unapplied = yield* appliedRecord;
          assert.deepStrictEqual(
            { ready: result?.ready, applied: unapplied },
            { ready: false, applied: null },
          );

          yield* caddy.setOffline(false);
          yield* caddySync.resync;
          const [, , ready] = yield* Readiness.check;
          assert.isTrue(ready?.ready, ready?.detail);
          yield* recordLooks;
          const recorded = yield* appliedRecord;
          assert.isNotNull(recorded);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            TestSystem.layer({
              gateway: { ...options, resources: { cpuMillis: 2000, memoryBytes: 1024 * MiB } },
            }),
          ),
        );
      }),
    ),
  );

  it.effect("cannot mix a stale sync snapshot with a replacement started mid-readiness", () =>
    onGateway(() =>
      Effect.gen(function* () {
        const dir = yield* TestStore.dataDir;
        const control = yield* FakeEngineControl;
        yield* control.addImage(GATEWAY_IMAGE);
        const options = {
          image: GATEWAY_IMAGE,
          adminSocket: `${dir}/gateway/admin.sock`,
          logDir: `${dir}/gateway-logs`,
        };
        yield* Effect.flatMap(CaddyContainer, (before) => before.ensureRunning).pipe(
          Effect.provide(
            TestSystem.layer({
              gateway: { ...options, resources: { cpuMillis: 1000, memoryBytes: 512 * MiB } },
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const caddyContainer = yield* CaddyContainer;
          const caddySync = yield* CaddySync;
          const caddy = yield* FakeCaddyControl;
          yield* caddySync.resync;
          assert.isNotNull((yield* caddySync.status).appliedRevision);
          yield* caddy.restart;
          yield* caddy.setOffline(true);
          // Replace the gateway right before the observation completes: readiness must still be false.
          const [, , during] = yield* Readiness.check.pipe(
            Effect.provideService(
              CaddyContainer,
              CaddyContainer.of({
                ...caddyContainer,
                observe: caddyContainer.ensureRunning.pipe(
                  Effect.orDie,
                  Effect.andThen(caddyContainer.observe),
                ),
              }),
            ),
          );
          assert.isNull((yield* caddySync.status).appliedRevision);
          assert.isFalse(during?.ready, during?.detail);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            TestSystem.layer({
              gateway: { ...options, resources: { cpuMillis: 2000, memoryBytes: 1024 * MiB } },
            }),
          ),
        );
      }),
    ),
  );

  it.effect("does not count a gateway the engine is restarting as one running to its spec", () =>
    onGateway(() =>
      managed(
        Effect.gen(function* () {
          const caddyContainer = yield* CaddyContainer;
          const control = yield* FakeEngineControl;
          const id = yield* gatewayId;
          yield* control.setRestarting(id, true);
          const runsToSpec = (yield* caddyContainer.observe).current;
          assert.isFalse(runsToSpec);
          const serving = yield* caddyContainer.serving;
          assert.isFalse(serving);
          const [, , restarting] = yield* Readiness.check;
          assert.isFalse(restarting?.ready, restarting?.detail);
          yield* recordApplied;
          yield* recordLooks;
          const held = yield* appliedRecord;
          assert.isNull(held);

          yield* control.setRestarting(id, false);
          yield* recordLooks;
          const recorded = yield* appliedRecord;
          assert.isNotNull(recorded);
        }),
      ),
    ),
  );

  it.effect("unpauses a gateway a snapshot left paused, and checks its config again", () =>
    onGateway(() =>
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

  it.effect("leaves a gateway that answered while its restart was looking it up running", () =>
    onGateway(() =>
      managed(
        Effect.gen(function* () {
          const container = yield* CaddyContainer;
          const caddy = yield* FakeCaddyControl;
          const sync = yield* CaddySync;
          const control = yield* FakeEngineControl;
          yield* caddy.setOffline(true);
          yield* sync.reconcileNow;
          yield* TestClock.adjust("119 seconds");
          const status = yield* control.pauseNext("list containers");
          yield* TestClock.adjust("5 seconds");
          yield* Deferred.await(status.reached);
          const restart = yield* control.pauseNext("list containers");
          yield* Deferred.succeed(status.release, undefined);
          yield* Deferred.await(restart.reached);
          yield* caddy.setOffline(false);
          const answered = yield* sync.reconcileNow;
          assert.isNull(answered.unreachableSince);
          yield* Deferred.succeed(restart.release, undefined);
          yield* TestClock.adjust("10 seconds");
          assert.isNull((yield* container.status).lastRestart);
        }),
      ),
    ),
  );

  it.effect(
    "restarts a running gateway whose admin socket stopped answering, once, and says so",
    () =>
      onGateway(() =>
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

  it.effect("stops restarting a gateway three restarts did not bring back, until asked", () =>
    onGateway(() =>
      managed(
        Effect.gen(function* () {
          const caddyContainer = yield* CaddyContainer;
          const caddy = yield* FakeCaddyControl;
          // Nothing restarts the fake's Caddy: every restart comes back just as deaf.
          const { restarts, minutes } = yield* watchRestarts;
          yield* caddy.setUnresponsive(true);
          yield* minutes(30);
          const [first = 0, second = 0, third = 0, ...more] = yield* restarts;
          assert.isEmpty(more);
          assert.isAbove(first, 0);
          assert.isAtLeast(second - first, 2 * 60_000, "waits the silence out again");
          assert.isAtLeast(third - second, 4 * 60_000, "then twice that");
          const held = yield* caddyContainer.status;
          assert.strictEqual(held.state, "running", "left serving");
          assert.isNotNull(held.restartsHeldSince);
          const caddySync = yield* CaddySync;
          const silent = yield* caddySync.status;
          assert.strictEqual(stateOf(silent), "unreachable");

          // Sync gateway rearms it and has restarted it by the time it answers.
          const asked = yield* Clock.currentTimeMillis;
          const rearmed = yield* caddyContainer.ensureRunning;
          assert.isNull(rearmed.restartsHeldSince);
          const restarted = yield* caddyContainer.status;
          assert.strictEqual(
            restarted.lastRestart === null
              ? null
              : DateTime.toEpochMillis(restarted.lastRestart.at),
            asked,
          );

          // Once its socket has answered for a while, a later silence gets three fresh restarts.
          yield* caddy.restart;
          yield* minutes(1);
          const once = yield* restarts;
          assert.lengthOf(once, 4);
          const synced = yield* driverUntil((status) => stateOf(status) === "synced");
          assert.strictEqual(stateOf(synced), "synced");
          yield* minutes(15);
          yield* caddy.setUnresponsive(true);
          yield* minutes(30);
          const fresh = yield* restarts;
          assert.lengthOf(fresh, 7);
          const heldAgain = yield* caddyContainer.status;
          assert.isNotNull(heldAgain.restartsHeldSince);
        }),
      ),
    ),
  );

  it.effect(
    "holds after three restarts when every restart answers for a minute, then goes deaf",
    () =>
      onGateway(() =>
        managed(
          Effect.gen(function* () {
            const caddyContainer = yield* CaddyContainer;
            const caddy = yield* FakeCaddyControl;
            const engine = yield* Engine;
            const { restarts, minutes } = yield* watchRestarts;
            // Each start brings a Caddy whose socket answers, until it stops a minute later.
            const starts = yield* engine.events({
              type: ["container"],
              event: ["start"],
              labels: { [Label.kind]: "gateway" },
            });
            yield* Effect.forkScoped(
              Stream.runForEach(starts, () =>
                caddy.restart.pipe(
                  Effect.andThen(Effect.sleep("1 minute")),
                  Effect.andThen(caddy.setUnresponsive(true)),
                  Effect.forkScoped,
                ),
              ),
            );
            yield* caddy.setUnresponsive(true);
            yield* minutes(60);
            const restarted = yield* restarts;
            assert.lengthOf(restarted, 3);
            const held = yield* caddyContainer.status;
            assert.isNotNull(held.restartsHeldSince);
          }),
        ),
      ),
  );

  it.effect("leaves a gateway that refused its config alone after one read went unanswered", () =>
    onGateway(() =>
      managed(
        Effect.gen(function* () {
          const caddy = yield* FakeCaddyControl;
          const caddySync = yield* CaddySync;
          const { restarts, minutes } = yield* watchRestarts;
          // Caddy refuses the config that would put its drifted one back.
          yield* caddy.rejectWhen(() => "unknown module");
          yield* caddy.tamper(GatewayConfig.canonical({ apps: {} }));
          yield* minutes(1);
          const refused = yield* caddySync.status;
          assert.strictEqual(stateOf(refused), "rejected");
          // One pass goes unanswered, then the socket answers again.
          yield* caddy.setUnresponsive(true);
          yield* minutes(1);
          const silent = yield* caddySync.status;
          assert.strictEqual(stateOf(silent), "unreachable");
          yield* caddy.setUnresponsive(false);
          yield* minutes(10);
          const restarted = yield* restarts;
          assert.lengthOf(restarted, 0);
          const answering = yield* caddySync.status;
          assert.strictEqual(stateOf(answering), "rejected");
          assert.strictEqual(answering.lastError?.detail, refused.lastError?.detail);
        }),
      ),
    ),
  );

  it.effect("restarts a gateway whose socket reads but never takes a config, three times", () =>
    onGateway(() =>
      managed(
        Effect.gen(function* () {
          const caddyContainer = yield* CaddyContainer;
          const caddy = yield* FakeCaddyControl;
          const caddySync = yield* CaddySync;
          const { restarts, minutes } = yield* watchRestarts;
          // Its config drifts, and every load to put it back hangs while reads answer.
          yield* caddy.setDeafToLoads(true);
          yield* caddy.tamper(GatewayConfig.canonical({ apps: {} }));
          yield* minutes(60);
          const restarted = yield* restarts;
          assert.lengthOf(restarted, 3);
          const held = yield* caddyContainer.status;
          assert.isNotNull(held.restartsHeldSince);
          const deaf = yield* caddySync.status;
          assert.strictEqual(stateOf(deaf), "unreachable");
        }),
      ),
    ),
  );
});
