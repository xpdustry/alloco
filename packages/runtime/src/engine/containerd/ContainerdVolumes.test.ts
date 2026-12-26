import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ContainerdVolumes from "./ContainerdVolumes.ts";

layer(BunServices.layer, { buildPerTest: true })("ContainerdVolumes", (it) => {
  it.effect("does not take a directory made in place of a missing one for the volume", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-volumes-" });
      const volumes = ContainerdVolumes.make({
        fs,
        dir: `${root}/engine`,
        installation: "test",
        userOf: () => Effect.succeedNone,
      });
      const device = `${root}/world`;
      yield* fs.makeDirectory(device);
      yield* volumes.createVolume({ name: "world", kind: "volume", device });
      yield* fs.remove(device, { recursive: true });
      const missing = yield* Effect.flip(volumes.inspectVolume("world"));
      assert.strictEqual(missing._tag, "EngineNotFound");
      yield* fs.makeDirectory(device);
      const replaced = yield* Effect.flip(volumes.inspectVolume("world"));
      assert.strictEqual(replaced._tag, "EngineNotFound");
      yield* volumes.createVolume({ name: "world", kind: "volume", device });
      const back = yield* volumes.inspectVolume("world");
      assert.strictEqual(back.mountpoint, device);
    }),
  );
});
