import * as Logger from "@alloco/core/observability/Logger.ts";
import * as FakeSelfContainers from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import * as Standalone from "@alloco/server/system/cli/Standalone.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { ran } from "#TestOffline.ts";

const twoNodes = Effect.gen(function* () {
  const control = yield* FakeSelfContainers.FakeSelfContainersControl;
  for (const name of ["alloco", "blue"]) {
    control.seed({
      id: `${name}-1`,
      name,
      image: "registry.example/alloco:1",
      running: true,
      restartPolicy: "always",
      labels: {},
      env: {},
    });
  }
  const host = yield* Host;
  const containers = yield* SelfContainers;
  const services = Context.make(Host, host).pipe(Context.add(SelfContainers, containers));
  const platform = Layer.merge(Layer.succeedContext(services), Logger.layer);
  const alloco = (argv: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
    ran(
      Standalone.run(["node", ...argv], () => platform),
      undefined,
      env,
    );
  return { control, alloco };
});

const provided = Effect.provide([FakeSelfContainers.layer, HostLayer.layer(), BunServices.layer]);

describe("alloco node", () => {
  it.effect("acts on the node that alloco-node belongs to unless given another", () =>
    Effect.gen(function* () {
      const { control, alloco } = yield* twoNodes;
      yield* alloco(["stop"], { ALLOCO_CONTAINER: "blue" });
      yield* alloco(["stop", "alloco"], { ALLOCO_CONTAINER: "blue" });
      yield* alloco(["start"]);
      assert.deepStrictEqual(control.calls(), [
        "stop:blue",
        "stop:alloco",
        "policy:alloco=always",
        "start:alloco",
      ]);
    }).pipe(provided),
  );

  it.effect("prints the log of this node's gateway, and says when there is none", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const engine = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-engine-" });
      const { control, alloco } = yield* twoNodes;
      const env = { ALLOCO_ENGINE_DIR: engine };
      control.addGateway("another.log");
      const missing = yield* alloco(["logs", "gateway"], env);
      assert.include(missing.err, "No gateway of this node has written a log");

      control.addGateway("own.log");
      yield* fs.writeFileString(`${engine}/own.log`, "one\ntwo\nthree\n");
      const all = yield* alloco(["logs", "gateway"], env);
      assert.strictEqual(all.out, "one\ntwo\nthree");
      const last = yield* alloco(["logs", "gateway", "--tail", "1"], env);
      assert.strictEqual(last.out, "three");
      const none = yield* alloco(["logs", "gateway", "--tail", "0"], env);
      assert.strictEqual(none.out, "");

      const silent = yield* alloco(["logs"], env);
      assert.include(silent.err, "alloco has not written any output yet.");
    }).pipe(Effect.scoped, provided),
  );
});
