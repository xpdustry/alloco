/** The node keeps one gateway container running to its spec, and Caddy on the node's config. */
import { MiB } from "@alloco/core/http/BoundedBody.ts";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { gatewayMounts } from "@alloco/runtime/engine/VolumePresence.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CaddyContainer, type Options, specOf } from "#domains/CaddyContainer.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import { FakeCaddyControl } from "#domains/FakeCaddy.ts";
import { stateOf } from "#domains/GatewayStatus.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import * as Readiness from "#units/UnitReadinessTracker.ts";

import * as TestSystem from "./TestSystem.ts";

const IMAGE = "alloco/gateway@sha256:1111";
const NEXT_IMAGE = "alloco/gateway@sha256:2222";

const optionsIn = (dir: string): Options => ({
  image: IMAGE,
  adminSocket: `${dir}/gateway/admin.sock`,
  logDir: `${dir}/gateway-logs`,
});

/** Runs `test` on a node whose gateway checks Caddy every 30 seconds, as a real one does. */
const onNode = <A, E, R>(test: (dir: string) => Effect.Effect<A, E, R>) =>
  TestLifecycle.world(
    () =>
      Effect.gen(function* () {
        const control = yield* FakeEngineControl;
        const caddy = yield* FakeCaddyControl;
        yield* control.addImage(IMAGE);
        yield* control.addImage(NEXT_IMAGE);
        // A new container's Caddy starts with no config of its own.
        yield* caddy.restart;
        return yield* Effect.flatMap(TestStore.dataDir, test);
      }),
    { checkEvery: Duration.seconds(30) },
  );

const withGateway = <A, E, R>(gateway: Options, test: Effect.Effect<A, E, R>) =>
  test.pipe(Effect.scoped, Effect.provide(TestSystem.layer({ gateway })));

const ensure = Effect.flatMap(CaddyContainer, (gateway) => gateway.ensureRunning);
const status = Effect.flatMap(CaddyContainer, (gateway) => gateway.status);

/** `test` on a node that keeps its gateway running for as long as the test lasts. */
const kept = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  onNode((dir) =>
    withGateway(
      optionsIn(dir),
      Effect.gen(function* () {
        const gateway = yield* CaddyContainer;
        yield* gateway.keepRunning;
        yield* gateway.ensureRunning;
        return yield* test;
      }),
    ),
  );

const gateways = Effect.flatMap(Engine, (engine) =>
  engine.listContainers({ [Label.kind]: "gateway" }),
);

/** The one gateway container that the engine has. */
const only = Effect.gen(function* () {
  const [container, ...others] = yield* gateways;
  if (container === undefined || others.length > 0) return yield* Effect.die("not one gateway");
  return container.id;
});

const created = Effect.map(
  Effect.flatMap(FakeEngineControl, (control) => control.created),
  Arr.filter(({ resolved }) => resolved.labels[Label.kind] === "gateway"),
);

/** Looks at `effect` as the woken fibers run and the clock moves, until `done`. */
const until = <A, E, R>(effect: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  TestClock.adjust("10 seconds").pipe(
    Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 20 })),
    Effect.andThen(effect),
    Effect.repeat({ times: 300, until: done }),
    Effect.tap((value) => Effect.sync(() => assert.isTrue(done(value)))),
  );

const synced = until(
  Effect.flatMap(CaddySync, (sync) => sync.status),
  (now) => stateOf(now) === "synced",
);

layer(TestStore.platform, { buildPerTest: true })("gateway runtime", (it) => {
  it.effect("creates one hardened gateway on the host's network, then leaves it be", () =>
    onNode((dir) =>
      withGateway(
        optionsIn(dir),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          // Left over with the wrong modes: the socket stays private, the logs readable.
          yield* fs.makeDirectory(`${dir}/gateway`, { mode: 0o755 });
          yield* fs.makeDirectory(`${dir}/gateway-logs`, { mode: 0o700 });
          const running = yield* ensure;
          assert.deepInclude(running, { state: "running", image: IMAGE });
          const socket = yield* fs.stat(`${dir}/gateway`);
          assert.strictEqual(socket.mode & 0o777, 0o700);
          const logs = yield* fs.stat(`${dir}/gateway-logs`);
          assert.strictEqual(logs.mode & 0o777, 0o755);

          yield* ensure;
          const all = yield* created;
          assert.lengthOf(all, 1);
          for (const { resolved } of all) {
            // No capability but this one, on a read-only root: @alloco/runtime/engine/Hardening.test.ts.
            assert.deepInclude(resolved, {
              network: { mode: "host" },
              restart: "always",
              capabilities: ["NET_BIND_SERVICE"],
              noNewPrivileges: true,
            });
            // Over TCP, every process on the host could change the config.
            assert.include(envLines(resolved.process).join("\n"), "CADDY_ADMIN=unix/");
          }
        }),
      ),
    ),
  );

  it.effect("starts a stopped gateway again, and replaces one of another spec or a copy", () =>
    onNode((dir) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const fs = yield* FileSystem.FileSystem;
        const options = optionsIn(dir);
        yield* withGateway(options, ensure);
        const first = yield* only;
        yield* engine.stopContainer(first);
        // `/run` is a tmpfs: the directory that the engine binds is gone after a reboot.
        yield* fs.remove(`${dir}/gateway`, { recursive: true });
        const restarted = yield* withGateway(options, ensure);
        assert.strictEqual(restarted.state, "running");
        const same = yield* only;
        assert.strictEqual(same, first);

        const wanted = specOf(engine.installation, options);
        const mounts = yield* gatewayMounts(engine, wanted.mounts ?? []);
        yield* engine.createContainer({ ...wanted, mounts, name: `${wanted.name}.copy` });
        yield* withGateway(options, ensure);
        const single = yield* only;
        assert.strictEqual(single, first);

        const upgraded = yield* withGateway({ ...options, image: NEXT_IMAGE }, ensure);
        assert.strictEqual(upgraded.image, NEXT_IMAGE);
        const next = yield* only;
        assert.notStrictEqual(next, first);
        const volumes = yield* engine.listVolumes({ [Label.kind]: "gateway-volume" });
        assert.lengthOf(volumes, 2, "the certificates stay");
      }),
    ),
  );

  it.effect("starts another image without the saved config, which may name a module it lacks", () =>
    onNode((dir) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const fs = yield* FileSystem.FileSystem;
        const name = objectName(engine.installation, "gateway", "config");
        yield* engine.createVolume({ name, kind: "gateway-volume", device: `${dir}/config` });
        yield* withGateway(optionsIn(dir), ensure);
        const saved = `${dir}/config/caddy/autosave.json`;
        yield* fs.makeDirectory(`${dir}/config/caddy`, { recursive: true });
        yield* fs.writeFileString(saved, '{"apps":{"crowdsec":{}}}');
        const gateway = yield* only;
        yield* engine.stopContainer(gateway);
        yield* withGateway(optionsIn(dir), ensure);
        const kept = yield* fs.exists(saved);
        assert.isTrue(kept, "the same container resumes from it");
        yield* withGateway({ ...optionsIn(dir), image: NEXT_IMAGE }, ensure);
        const left = yield* fs.exists(saved);
        assert.isFalse(left);
      }),
    ),
  );

  it.effect("brings the gateway back with its config, however it went down", () =>
    kept(
      Effect.gen(function* () {
        const engine = yield* Engine;
        const control = yield* FakeEngineControl;
        const caddy = yield* FakeCaddyControl;
        const first = yield* only;
        const goesDown = [
          engine.stopContainer(first),
          engine.killContainer(first),
          control.exit(first, { exitCode: 1 }),
          // The watch hears no death: the next look finds it.
          control.exitUnseen(first),
          engine.pauseContainer(first),
          engine.removeContainer(first, { force: true }),
        ];
        for (const down of goesDown) {
          yield* synced;
          yield* caddy.restart;
          yield* down;
          yield* until(status, ({ state }) => state === "running");
          yield* synced;
        }
        const last = yield* only;
        assert.notStrictEqual(last, first);
        const all = yield* created;
        assert.lengthOf(all, 2, "only the removed gateway is made again");
      }),
    ),
  );

  it.effect("stops bringing the gateway back once its scope closes", () =>
    onNode((dir) =>
      withGateway(
        optionsIn(dir),
        Effect.gen(function* () {
          const engine = yield* Engine;
          const gateway = yield* CaddyContainer;
          yield* Effect.scoped(Effect.andThen(gateway.keepRunning, gateway.ensureRunning));
          const id = yield* only;
          yield* engine.stopContainer(id);
          yield* TestClock.adjust("1 minute");
          const down = yield* status;
          assert.strictEqual(down.state, "stopped");
        }),
      ),
    ),
  );

  it.effect("says when the engine does not answer, and when it manages no gateway", () =>
    onNode((dir) =>
      Effect.gen(function* () {
        const control = yield* FakeEngineControl;
        const seen = Effect.map(withGateway(optionsIn(dir), status), ({ state }) => state);
        const missing = yield* seen;
        assert.strictEqual(missing, "missing");
        yield* control.disconnect;
        const offline = yield* seen;
        assert.strictEqual(offline, "engine_offline");
        const unmanaged = yield* ensure.pipe(Effect.provide(TestSystem.layer()));
        assert.strictEqual(unmanaged.state, "unmanaged");
      }),
    ),
  );

  it.effect("is ready only once the gateway of its own spec took its config", () =>
    onNode((dir) =>
      Effect.gen(function* () {
        const limitedTo = (cpuMillis: number): Options => ({
          ...optionsIn(dir),
          resources: { cpuMillis, memoryBytes: 512 * MiB },
        });
        const isReady = Effect.map(Readiness.check, ([, , gateway]) => gateway?.ready);
        // The gateway from before the restart, with the limits of then, takes the config too.
        yield* withGateway(limitedTo(1000), ensure);
        yield* withGateway(
          limitedTo(2000),
          Effect.gen(function* () {
            const sync = yield* CaddySync;
            const caddy = yield* FakeCaddyControl;
            const control = yield* FakeEngineControl;
            yield* sync.reconcileNow;
            const old = yield* isReady;
            assert.isFalse(old);
            yield* caddy.restart;
            yield* caddy.setOffline(true);
            yield* ensure;
            const silent = yield* isReady;
            assert.isFalse(silent);
            yield* caddy.setOffline(false);
            yield* sync.reconcileNow;
            const serving = yield* isReady;
            assert.isTrue(serving);
            const id = yield* only;
            yield* control.setRestarting(id, true);
            const restarting = yield* isReady;
            assert.isFalse(restarting);
          }),
        );
      }),
    ),
  );

  it.effect("restarts a gateway silent for two minutes, three times at most until asked", () =>
    kept(
      Effect.gen(function* () {
        const caddy = yield* FakeCaddyControl;
        const engine = yield* Engine;
        yield* synced;
        let starts = 0;
        const events = yield* engine.events({
          type: ["container"],
          event: ["start"],
          labels: { [Label.kind]: "gateway" },
        });
        yield* Effect.forkScoped(Stream.runForEach(events, () => Effect.sync(() => (starts += 1))));

        yield* caddy.setUnresponsive(true);
        yield* TestClock.adjust("90 seconds");
        const quiet = yield* status;
        assert.isNull(quiet.lastRestart);
        const held = yield* until(status, ({ restartsHeldSince }) => restartsHeldSince !== null);
        assert.strictEqual(held.state, "running", "left serving");
        assert.include(held.lastRestart?.reason, "its admin socket answered nothing since");
        yield* TestClock.adjust("1 hour");
        assert.strictEqual(starts, 3);

        // Whoever asks gets another restart, and a gateway that answers again is left alone.
        const asked = yield* ensure;
        assert.isNull(asked.restartsHeldSince);
        yield* caddy.restart;
        yield* synced;
        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(starts, 4);
      }),
    ),
  );

  it.effect("gives a gateway that answers for a minute after each restart no more than three", () =>
    kept(
      Effect.gen(function* () {
        const caddy = yield* FakeCaddyControl;
        const engine = yield* Engine;
        yield* synced;
        let starts = 0;
        const events = yield* engine.events({
          type: ["container"],
          event: ["start"],
          labels: { [Label.kind]: "gateway" },
        });
        yield* Effect.forkScoped(
          Stream.runForEach(events, () =>
            Effect.gen(function* () {
              starts += 1;
              yield* caddy.restart;
              yield* Effect.sleep("1 minute");
              yield* caddy.setUnresponsive(true);
            }),
          ),
        );
        yield* caddy.setUnresponsive(true);
        yield* until(status, ({ restartsHeldSince }) => restartsHeldSince !== null);
        yield* TestClock.adjust("1 hour");
        assert.strictEqual(starts, 3);
      }),
    ),
  );
});
