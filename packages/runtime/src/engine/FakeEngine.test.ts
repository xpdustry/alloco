import { Ids, Ownership } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Engine from "./Engine.ts";
import type { ContainerCreateSpec } from "./EngineTypes.ts";
import * as FakeEngine from "./FakeEngine.ts";
import { Label } from "./Labels.ts";
import { ownedVolume } from "./VolumePresence.ts";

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

    it.effect(
      "reports the tmpfs sizes a container was created with, whatever it is resized to",
      () =>
        Effect.gen(function* () {
          const engine = yield* Engine.Engine;
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage("nginx:1.27");
          const id = yield* engine.createContainer({
            ...spec,
            resources: { cpuMillis: 1000, memoryBytes: 1500 * MiB },
          });
          yield* engine.updateContainer(id, {
            cpuMillis: 1000,
            memoryBytes: 2048 * MiB,
            pidsLimit: 256,
          });
          const { hostConfig } = yield* engine.inspectContainer(id);
          assert.strictEqual(hostConfig.shmSize, 375 * MiB);
          assert.include(hostConfig.tmpfs["/tmp"], `size=${375 * MiB}`);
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

    it.effect("reads an image's declared volumes and a container's stats", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("postgres:17", { volumes: ["/var/lib/postgresql/data"] });
        const image = yield* engine.pullImage("postgres:17");
        assert.deepStrictEqual(image.volumes, ["/var/lib/postgresql/data"]);
        const volumeId = Ids.VolumeId.make("vol_01jz0000000000000000000000");
        const data = yield* engine.createVolume({
          name: "alloco.inst1.data",
          kind: "volume",
          labels: { [Label.volume]: volumeId },
        });
        const id = yield* engine.createContainer({
          name: "alloco.inst1.op_1.reader",
          kind: "helper",
          image: "postgres:17",
          user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
          resources: { cpuMillis: 100, memoryBytes: 64 * 1024 * 1024 },
          mounts: [
            {
              type: "volume",
              volume: yield* ownedVolume(engine, data.name, volumeId),
              target: "/var/lib/postgresql/data",
            },
          ],
          network: { mode: "none" },
        });
        const [created] = yield* control.created;
        assert.strictEqual(created?.resolved.network.mode, "none");

        yield* control.setStats(id, {
          networks: { rxBytes: 10, txBytes: 20 },
          cpuUsageNanos: 5,
          memoryBytes: 7,
          pids: 3,
        });
        assert.deepStrictEqual((yield* engine.stats(id)).networks, { rxBytes: 10, txBytes: 20 });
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

    it.effect("keeps project networks and volumes to their own labels", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const network = yield* engine.createNetwork({
          name: "alloco.inst1.prj_1",
          kind: "project-network",
          subnet: "10.88.1.0/24",
        });
        assert.deepStrictEqual((yield* engine.inspectNetwork(network)).subnets, ["10.88.1.0/24"]);
        assert.strictEqual(
          (yield* Effect.flip(
            engine.createNetwork({
              name: "alloco.inst1.prj_1",
              kind: "project-network",
              subnet: "10.88.1.0/24",
            }),
          ))._tag,
          "EngineConflict",
        );
        yield* engine.createVolume({
          name: "alloco.inst1.vol_1",
          kind: "volume",
          device: "/srv/alloco/volumes/vol_1.1",
        });
        assert.strictEqual(
          (yield* Effect.flip(
            engine.createVolume({ name: "alloco.inst1.vol_1", kind: "gateway-volume" }),
          ))._tag,
          "EngineConflict",
        );
        const elsewhere = yield* Effect.flip(
          engine.createVolume({
            name: "alloco.inst1.vol_1",
            kind: "volume",
            device: "/srv/alloco/volumes/vol_1.2",
          }),
        );
        assert.strictEqual(elsewhere._tag, "EngineConflict", "it holds another directory's files");
        const volumes = yield* engine.listVolumes();
        assert.lengthOf(volumes, 1);
        yield* engine.removeNetwork(network);
        const networks = yield* engine.listNetworks();
        assert.deepStrictEqual(networks, []);
      }),
    );
  },
);
