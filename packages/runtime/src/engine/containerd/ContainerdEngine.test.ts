import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as Logger from "@alloco/core/observability/Logger.ts";
import * as BunCrypto from "@effect/platform-bun/BunCrypto";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as FakeHost from "../../host/FakeHost.ts";
import * as DnsRegistry from "../../net/DnsRegistry.ts";
import * as FakeCgroupMetrics from "../../net/FakeCgroupMetrics.ts";
import * as FakeKernel from "../../net/FakeKernel.ts";
import * as NetworkRuntime from "../../net/NetworkRuntime.ts";
import { ContainerId } from "../EngineTypes.ts";
import * as KnownSecrets from "../KnownSecrets.ts";
import { Label } from "../Labels.ts";
import * as ContainerdEngine from "./ContainerdEngine.ts";
import { Containers, Tasks, TaskStatus } from "./ContainerdMessages.ts";
import * as Records from "./ContainerExtensionCodecs.ts";
import type * as Grpc from "./Grpc.ts";
import * as Networks from "./Networks.ts";
import * as TestConnection from "./TestConnection.ts";

const INSTALLATION = "test";
const ID = ContainerId.make("c1");

const platform = Layer.mergeAll(
  NetworkRuntime.layerWithRelay({ installation: INSTALLATION }).pipe(
    Layer.provide(DnsRegistry.layer),
    Layer.provide(FakeKernel.layer),
  ),
  FakeCgroupMetrics.layer,
  KnownSecrets.layerNone,
  Client.layer,
  BunCrypto.layerSecureRandom,
).pipe(
  Layer.provide(Logger.silent),
  Layer.provideMerge(FakeHost.layer),
  Layer.provideMerge(BunServices.layer),
);

layer(platform, { buildPerTest: true })("containers an earlier alloco left running", (it) => {
  it.effect("leaves no bridge when its ownership record cannot be saved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const runtime = yield* NetworkRuntime.NetworkRuntime;
      const networks = Networks.make({ fs, dir, installation: INSTALLATION, runtime });
      yield* fs.makeDirectory(`${dir}/red.json.next`);
      const spec = { name: "red", kind: "project-network", subnet: "10.42.1.0/24" } as const;
      yield* Effect.flip(networks.createNetwork(spec));
      yield* networks.createNetwork({ ...spec, name: "blue" });
    }),
  );

  it.effect("keeps checking health and refuses to infer an exit from an unreadable task", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const created = yield* Records.created.pack("test", {
        name: "server",
        image: "image",
        stopSignal: "TERM",
        console: true,
        healthcheck: { Test: ["CMD", "check"], Interval: 1e9, Retries: 1 },
        restart: "never",
        output: "logged",
        network: null,
        ports: [],
        views: [],
        mounts: [],
        hostBase: null,
        projectId: null,
      });
      const spec = yield* Records.spec.pack("test", {
        ociVersion: "1.2.0",
        process: {
          terminal: false,
          user: { uid: 0, gid: 0, additionalGids: [] },
          args: [],
          env: [],
          cwd: "/",
          capabilities: { bounding: [], effective: [], permitted: [] },
          rlimits: [],
          noNewPrivileges: true,
          oomScoreAdj: 0,
        },
        root: { path: "rootfs", readonly: false },
        hostname: "server",
        mounts: [],
        linux: {
          cgroupsPath: "",
          resources: {
            memory: { limit: 1, swap: 1 },
            cpu: { quota: 1, period: 1 },
            pids: { limit: 1 },
          },
          namespaces: [],
          sysctl: {},
          maskedPaths: [],
          readonlyPaths: [],
        },
      });
      const container = {
        id: ID,
        spec,
        labels: { [Label.installation]: INSTALLATION, [Label.kind]: "server" },
        extensions: { [Records.CREATED]: created },
      };
      let status: number = TaskStatus.running;
      const { connection } = TestConnection.make([
        TestConnection.on(Containers.ListStream, () => Effect.succeed({ container })),
        TestConnection.on(Containers.Get, () => Effect.succeed({ container })),
        TestConnection.on(Containers.Update, () => Effect.succeed({ container })),
        TestConnection.on(Tasks.Get, () =>
          Effect.succeed({ process: { id: ID, pid: 999_999_999, status } }),
        ),
      ]);
      const engine = yield* ContainerdEngine.make(
        {
          installation: INSTALLATION,
          engineDir: `${dir}/engine`,
          stateDir: `${dir}/state`,
          initPath: "/unused",
          onlyRemoves: true,
        },
        Effect.succeed<Grpc.Connection>({
          ...connection,
          stream: (method, request, ask) =>
            Stream.fromEffect(connection.call(method, request, ask)),
        }),
      );
      const live = yield* engine.listLiveMounters;
      assert.strictEqual(live[0]?.id, ID);
      // Adoption and the probe open real files. Advance only once the watcher has armed its check.
      yield* TestClock.testClockWith((clock) =>
        Effect.yieldNow.pipe(
          Effect.repeat({ until: () => clock.stateUnsafe().sleeps.some(([at]) => at === 1_000) }),
        ),
      );
      yield* TestClock.adjust("1 second");
      const { state } = yield* engine
        .inspectContainer(ID)
        .pipe(Effect.repeat({ until: (found) => found.state.health !== "starting" }));
      // Its check cannot run here either, which only a check that was made can say.
      assert.strictEqual(state.health, "unhealthy");
      for (const unknown of [0, 99]) {
        status = unknown;
        const inspect = yield* Effect.flip(engine.inspectContainer(ID));
        const mounters = yield* engine.listLiveMounters;
        const listed = yield* engine.listContainers();
        assert.strictEqual(inspect._tag, "EngineOffline");
        assert.include(inspect.message, ID);
        assert.strictEqual(mounters[0]?.state, "unknown");
        assert.strictEqual(listed[0]?.state, "unknown");
      }
    }),
  );
});
