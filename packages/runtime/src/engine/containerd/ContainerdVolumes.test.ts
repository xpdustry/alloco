import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ContainerdVolumes from "./ContainerdVolumes.ts";

layer(BunServices.layer, { buildPerTest: true })("ContainerdVolumes", (it) => {
  it.effect("does not have a recorded volume only while its directory is missing", () =>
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
      yield* volumes.createVolume({ name: "world", kind: "volume", device });
      const missing = yield* Effect.flip(volumes.inspectVolume("world"));
      assert.strictEqual(missing._tag, "EngineNotFound");
      yield* fs.makeDirectory(device);
      const back = yield* volumes.inspectVolume("world");
      assert.strictEqual(back.mountpoint, device);
    }),
  );
});
