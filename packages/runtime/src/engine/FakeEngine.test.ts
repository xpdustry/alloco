import { Ownership } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Engine from "./Engine.ts";
import type { ContainerCreateSpec } from "./EngineTypes.ts";
import * as FakeEngine from "./FakeEngine.ts";
import { Label } from "./Labels.ts";

const MiB = 1024 * 1024;

const spec = {
  name: "alloco.inst1.unt_1",
  kind: "server",
  labels: { [Label.unit]: "unt_1" },
  image: "nginx:1.27",
  user: { uid: Ownership.containerUid(101), gid: Ownership.containerGid(101) },
  resources: { cpuMillis: 500, memoryBytes: 256 * MiB },
  network: { mode: "none" },
  console: true,
} satisfies ContainerCreateSpec;

layer(FakeEngine.layer({ installation: "inst1" }), { buildPerTest: true })(
  "runtime/engine/FakeEngine",
  (it) => {
    it.effect("fails a call without changing anything, and loses its socket", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("nginx:1.27");
        const id = yield* engine.createContainer(spec);

        yield* control.failNext("start container", 1, "server");
        const refused = yield* Effect.flip(engine.startContainer(id));
        assert.include(refused, { _tag: "EngineError", detail: "HTTP 500" });
        const after = yield* engine.inspectContainer(id);
        assert.isFalse(after.state.running);
        yield* control.failNext("start container");
        const lost = yield* Effect.flip(engine.startContainer(id));
        assert.strictEqual(lost._tag, "EngineOffline");
      }),
    );

    it.effect("goes offline and comes back", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.disconnect;
        assert.strictEqual((yield* Effect.flip(engine.ping))._tag, "EngineOffline");
        assert.strictEqual((yield* Effect.flip(engine.listContainers()))._tag, "EngineOffline");
        yield* control.reconnect;
        yield* engine.ping;
      }),
    );

    it.effect(
      "never sees or touches another installation's, unlabelled-kind, or wrong-kind objects",
      () =>
        Effect.gen(function* () {
          const engine = yield* Engine.Engine;
          const control = yield* FakeEngine.FakeEngineControl;
          const foreign = yield* control.plantForeignContainer("someone-elses", {
            [Label.installation]: "other",
            [Label.kind]: "server",
          });
          const noKind = yield* control.plantForeignContainer("inst-only", {
            [Label.installation]: "inst1",
          });
          const wrongKind = yield* control.plantForeignContainer("wrong-kind", {
            [Label.installation]: "inst1",
            [Label.kind]: "volume",
          });
          const badNet = yield* control.plantForeignNetwork("wrong-net", {
            [Label.installation]: "inst1",
            [Label.kind]: "server",
          });
          yield* control.plantForeignVolume("inst-only-vol", { [Label.installation]: "inst1" });
          yield* control.plantForeignVolume("wrong-kind-vol", {
            [Label.installation]: "inst1",
            [Label.kind]: "project-network",
          });
          for (const id of [foreign, noKind, wrongKind]) {
            assert.strictEqual(
              (yield* Effect.flip(engine.stopContainer(id)))._tag,
              "EngineNotFound",
            );
            assert.strictEqual(
              (yield* Effect.flip(engine.removeContainer(id, { force: true })))._tag,
              "EngineNotFound",
            );
          }
          assert.strictEqual(
            (yield* Effect.flip(engine.inspectNetwork(badNet)))._tag,
            "EngineNotFound",
          );
          assert.strictEqual(
            (yield* Effect.flip(engine.inspectVolume("inst-only-vol")))._tag,
            "EngineNotFound",
          );
          assert.strictEqual(
            (yield* Effect.flip(engine.inspectVolume("wrong-kind-vol")))._tag,
            "EngineNotFound",
          );
          const listed = yield* engine.listContainers();
          const listedNets = yield* engine.listNetworks();
          const listedVols = yield* engine.listVolumes();
          assert.deepStrictEqual(listed, []);
          assert.deepStrictEqual(listedNets, []);
          assert.deepStrictEqual(listedVols, []);
        }),
    );

    it.effect("reads the engine when a list runs, not when its effect was made", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("nginx:1.27");
        const containers = engine.listContainers();
        const volumes = engine.listVolumes();
        const networks = engine.listNetworks();
        assert.deepStrictEqual(
          [(yield* containers).length, (yield* volumes).length, (yield* networks).length],
          [0, 0, 0],
        );
        yield* engine.createContainer(spec);
        yield* engine.createVolume({ name: "alloco.inst1.vol_1", kind: "volume" });
        yield* engine.createNetwork({
          name: "alloco.inst1.prj_1",
          kind: "project-network",
          subnet: "10.88.1.0/24",
        });
        assert.deepStrictEqual(
          [(yield* containers).length, (yield* volumes).length, (yield* networks).length],
          [1, 1, 1],
        );
      }),
    );
  },
);
